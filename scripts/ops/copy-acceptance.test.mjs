import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildQuery, evaluate, isAllowed, isRiskCap, render } from "./copy-acceptance.mjs";
import { inlineParams, parseArgs, readOnlyScript } from "./ops-db.mjs";

const NOW = Date.parse("2026-11-10T12:00:00Z");
const day = (n) => new Date(NOW - n * 24 * 60 * 60 * 1000).toISOString();
let seq = 0;
/** One dispatch row as the statement returns it (settled unless `state` says otherwise). */
function dispatch({ leg, coin, at, state = "settled", reason = null, sign = leg === "open" ? 1 : -1, fill = `fill${++seq}`, adjustmentId = null, id }) {
  const rowId = id ?? `m1|${fill}|${leg}`;
  return { id: rowId, mandate_id: "m1", account_id: "acct1", source_fill_id: fill, leg, coin, state, reason, attempts: 1, adjustment_id: adjustmentId,
    leader_time: at, received_at: at, first_attempt_at: at, sent_at: at, acked_at: at, settled_at: state === "settled" ? at : null, created_at: at, updated_at: at,
    leg_sign: sign, leg_size: "1", leg_fraction: leg === "close" ? "1" : null, leg_state: state === "settled" ? "settled" : state, fill_side: sign === 1 ? "B" : "A", fill_start_position: "0", fill_sz: "1" };
}
function report(dispatches, extra = {}) {
  return {
    queried_at: day(0),
    strategy: { id: 7, user_id: 1, mode: "testnet", network: "mainnet", status: "active", activated_at: day(12), created_at: day(12), stopped_at: null, pause_new_risk: false, reduce_only: false },
    mandates: [{ id: "m1", account_id: "acct1", state: "active", source_network: "mainnet", leader_address: "0x" + "1".repeat(40), created_at: day(12), activation_cursor: day(12), expires_at: day(-20) }],
    dispatches,
    accounts: [{ account_id: "acct1", address: "0x" + "2".repeat(40), account_state: "ready", quarantined: false, reason: null, updated_at: null }],
    quarantined_reservations: [],
    streams: [{ id: "mainnet:0x" + "1".repeat(40), state: "ready", last_issue: null, coverage_through: day(0), updated_at: day(0) }],
    ...extra,
  };
}
/** Every leg type D16 names, inside the first days of the copy. */
function fullHistory() {
  seq = 0;
  const lead = dispatch({ leg: "open", coin: "ETH", at: day(10.5), fill: "lead" });
  lead.adjustment_id = lead.id;
  return [
    dispatch({ leg: "open", coin: "BTC", at: day(11), sign: 1 }),
    dispatch({ leg: "open", coin: "BTC", at: day(10.8), sign: 1 }),                                   // add
    lead, dispatch({ leg: "open", coin: "ETH", at: day(10.5), state: "refused", reason: "merged_into_adjustment", adjustmentId: lead.id }),
    dispatch({ leg: "close", coin: "BTC", at: day(10), sign: -1 }),
    dispatch({ leg: "open", coin: "BTC", at: day(10), sign: -1 }),                                    // flip (same fill as the close)
    dispatch({ leg: "close", coin: "BTC", at: day(9.5), state: "refused", reason: "no_follower_position" }),
    dispatch({ leg: "open", coin: "SOL", at: day(9), state: "refused", reason: "below_min_notional" }),
    dispatch({ leg: "open", coin: "SOL", at: day(8.5), state: "refused", reason: "live_risk_sizing_above_cap" }),
    dispatch({ leg: "open", coin: "SOL", at: day(8.2), state: "refused", reason: "signal_expired" }),
    dispatch({ leg: "open", coin: "SOL", at: day(8.1), state: "refused", reason: "unattempted_expired" }),
  ];
}

test("allowed and risk-cap reasons", () => {
  for (const r of ["no_follower_position", "merged_into_adjustment", "signal_expired", "merged_signal_expired", "price_moved", "live_source_price_deviation",
    "below_min_notional", "below_min_after_rounding", "unattempted_expired", "live_risk_sizing_above_cap", "max_strategy_exposure", "risk_cap_max_order"]) assert.equal(isAllowed(r), true, r);
  for (const r of ["live_settlement_needs_owner", "exchange_order_never_placed", "live_execution_failed", "copy_stopping", "(null)", "flip_close_not_settled"]) assert.equal(isAllowed(r), false, r);
  assert.equal(isRiskCap("live_risk_leverage"), true);
  assert.equal(isRiskCap("below_min_notional"), false);
});

test("PASS: every leg type seen and 7 clean days", () => {
  const r = evaluate(report(fullHistory()), { nowMs: NOW });
  assert.deepEqual(r.legs, { open: 4, add: 1, merged: 1, merged_members: 1, close: 1, flip: 1, min_notional_refusal: 1, risk_cap_refusal: 1 });
  assert.deepEqual(r.missing_legs, []);
  assert.deepEqual(r.not_allowed, []);
  assert.equal(r.streak.start, day(12));
  assert.equal(r.streak.day_of_7, 7);
  assert.deepEqual(r.reasons, []);
  assert.equal(r.verdict, "PASS");
  assert.match(render(r), /\(f\) PASS/);
});

test("FAIL: a refusal outside the list restarts the count at its last occurrence", () => {
  const rows = [...fullHistory(),
    dispatch({ leg: "open", coin: "DOGE", at: day(5), state: "refused", reason: "live_execution_failed", id: "m1|x1|open" }),
    dispatch({ leg: "open", coin: "DOGE", at: day(2.5), state: "refused", reason: "live_execution_failed", id: "m1|x2|open" })];
  const r = evaluate(report(rows), { nowMs: NOW });
  assert.equal(r.verdict, "FAIL");
  const bad = r.not_allowed.find((e) => e.reason === "live_execution_failed");
  assert.equal(bad.count, 2);
  assert.equal(bad.first_id, "m1|x1|open");
  assert.equal(bad.last_id, "m1|x2|open");
  assert.equal(r.streak.start, day(2.5));
  assert.equal(r.streak.day_of_7, 3);
  assert.deepEqual(r.streak.last_reset, { kind: "refusal", what: "live_execution_failed", at: day(2.5), id: "m1|x2|open" });
  assert.ok(r.reasons.some((x) => x.includes("live_execution_failed×2")));
  assert.ok(r.reasons.some((x) => x.startsWith("clean streak is day 3 of 7")));
});

test("FAIL: quarantine and a settlement that went to the owner", () => {
  const rows = [...fullHistory(), dispatch({ leg: "close", coin: "ETH", at: day(1), state: "refused", reason: "live_settlement_needs_owner", id: "m1|q|close" })];
  const r = evaluate(report(rows, {
    accounts: [{ account_id: "acct1", address: "0x" + "2".repeat(40), account_state: "ready", quarantined: true, reason: "live_settlement_needs_owner", updated_at: day(1) }],
    quarantined_reservations: [{ key: "mainnet:0xabc:0xcloid", account_id: "acct1", coin: "ETH", cloid: "0xcloid", state: "quarantined", revision: 2, created_at: day(1.1), updated_at: day(1) }],
  }), { nowMs: NOW });
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.settlement_needs_owner.length, 1);
  assert.equal(r.quarantined_reservations.length, 1);
  assert.equal(r.accounts[0].quarantined, true);
  assert.equal(r.streak.day_of_7, 2);
  assert.ok(r.reasons.some((x) => x.startsWith("account quarantined: acct1")));
  assert.ok(r.reasons.some((x) => x === "1 settlement(s) went to the owner"));
});

test("FAIL: required leg types still missing, --since moves the start", () => {
  const rows = fullHistory().filter((d) => !(d.leg === "open" && d.coin === "BTC" && d.leg_sign === -1) && d.reason !== "live_risk_sizing_above_cap");
  const r = evaluate(report(rows), { nowMs: NOW, sinceMs: Date.parse(day(3)) });
  assert.deepEqual(r.missing_legs, ["flip", "risk_cap_refusal"]);
  assert.equal(r.counted_from, day(3));
  assert.equal(r.streak.day_of_7, 4);
  assert.equal(r.verdict, "FAIL");
});

test("a stopped copy and an unknown copy", () => {
  const r = evaluate(report(fullHistory(), { strategy: { ...report([]).strategy, status: "stopped", stopped_at: day(1) } }), { nowMs: NOW });
  assert.equal(r.verdict, "FAIL");
  assert.equal(r.reasons[0], "copy is stopped, not active");
  assert.throws(() => evaluate({ strategy: null, dispatches: [] }, { nowMs: NOW }), /no copy with that id/);
});

test("the evaluation is deterministic whatever the row order", () => {
  const rows = fullHistory();
  const a = evaluate(report(rows), { nowMs: NOW });
  const b = evaluate(report([...rows].reverse()), { nowMs: NOW });
  assert.deepEqual(a, b);
});

test("--sql-only renders the read-only statement with literal parameters", () => {
  const { text, params } = buildQuery(42, Date.parse("2026-11-01T00:00:00Z"));
  const script = readOnlyScript(text, params);
  assert.ok(script.startsWith("BEGIN READ ONLY;\n"));
  assert.ok(script.endsWith(";\nROLLBACK;\n"));
  assert.ok(!/\$\d/.test(script), "no parameter placeholder left");
  assert.ok(script.includes("WHERE id = 42"));
  assert.ok(script.includes("d.created_at >= '2026-11-01T00:00:00.000Z'::timestamptz"));
  assert.equal(inlineParams("$1 $10 $2", ["a'b", 2, 3, 4, 5, 6, 7, 8, 9, "ten"]), "'a''b' 'ten' 2");
});

test("argument parsing", () => {
  assert.deepEqual(parseArgs(["--strategy", "7", "--json", "--since=2026-11-01T00:00:00Z"], { strategy: "value", json: "flag", since: "value" }),
    { strategy: "7", json: true, since: "2026-11-01T00:00:00Z" });
  assert.throws(() => parseArgs(["--nope"], { strategy: "value" }), /unknown option/);
  assert.throws(() => parseArgs(["--strategy"], { strategy: "value" }), /needs a value/);
});

// Against a migrated scratch database (scripts/test-database.mjs): the
// statement names only columns the schema has. Skipped without TEST_DATABASE_ADMIN_URL.
test("the statement runs against the real schema", { skip: !process.env.TEST_DATABASE_ADMIN_URL && "TEST_DATABASE_ADMIN_URL unset" }, async () => {
  const { withTestDatabase } = await import("../test-database.mjs");
  const { readOnlyQuery } = await import("./ops-db.mjs");
  await withTestDatabase(async (url) => {
    const { text, params } = buildQuery(1, undefined);
    const rows = await readOnlyQuery(url, text, params);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].report.strategy, null);
    assert.deepEqual(rows[0].report.dispatches, []);
    assert.throws(() => evaluate(rows[0].report, { nowMs: NOW }), /no copy with that id/);
  });
});

// ── Reason coverage (D16): every refusal code the live copy path can emit is classified ────────────────────────────
// The expected list is the one the verdict above applies (isAllowed). This reads the emitting sources and fails when a
// code is neither expected nor consciously classified, so a new refusal cannot silently restart the 7-day count, and an
// expected one cannot silently drop off the list. A scripted, offline check: it shortens nothing by itself (see the PR).
const src = (file) => readFileSync(new URL(`../../apps/api/src/copy/${file}`, import.meta.url), "utf8");
const snake = /['"]([a-z][a-z0-9]*(?:_[a-z0-9]+)+)['"]/g;
const literals = (text, re) => new Set([...text.matchAll(re)].map((m) => m[1]));
/** Codes the live risk gate (live-account-risk.ts) refuses with: its own quoted codes, the three scopes' pause and
 * reduce-only controls, and copy-risk.ts's symbol refusals and order-rate `frequency`. */
function emittedByRiskGate() {
  const gate = src("live/live-account-risk.ts");
  const codes = literals(gate, snake);
  for (const must of ["frequency", "${scope}_paused", "${scope}_reduce_only", "symbolRefusal"]) assert.ok(gate.includes(must), `live-account-risk.ts no longer mentions ${must}: update this scan`);
  for (const scope of ["platform", "user", "strategy"]) { codes.add(`${scope}_paused`); codes.add(`${scope}_reduce_only`); }
  codes.add("frequency");
  const risk = src("copy-risk.ts");
  for (const c of ["symbol_not_allowed", "symbol_blocked"]) { assert.ok(risk.includes(`"${c}"`), c); codes.add(c); }
  // Not refusal codes: policy/account vocabulary the gate compares against.
  for (const notCode of ["copy_start_mode"]) codes.delete(notCode);
  return codes;
}
/** Reasons the engine writes onto a dispatch (copy-live-engine.ts): `reason: '…'` updates and its PERMANENT set. */
function emittedByEngine() {
  const engine = src("live-worker/copy-live-engine.ts");
  const codes = literals(engine, /reason: '([a-z][a-z0-9_]*)'/g);
  const permanent = engine.match(/const PERMANENT = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(permanent, "PERMANENT set not found in copy-live-engine.ts: update this scan");
  for (const c of literals(permanent[1], /'([a-z][a-z0-9_]*)'/g)) codes.add(c);
  codes.delete("live_account_unsupported_abstraction"); // compared, not written as a reason of its own
  return codes;
}
/** Codes that are neither on D16's expected list nor evidence failures (`live_risk_*`: the gate could not prove
 * something, always a defect to look at). Each one is a decision: `defect` (restarts the count, as D16 says) or
 * `question` (ASSUMPTION, needs Paul's decision: the harness lists it as expected, or it is an owner action). */
const CLASSIFIED = new Map([
  ...["direction_mismatch", "fixed_trade_size", "reduce_direction_mismatch", "reduce_only_required", "reduce_size_exceeded", "symbol_blocked", "symbol_not_allowed",
    "live_budget_over_capacity", "live_leg_attempt_unproven", "exchange_order_never_placed", "live_market_unknown", "live_account_unsupported_role", "live_leverage_update_rejected",
    "flip_close_not_settled", "no_copyable_leg", "position_liquidated"].map((c) => [c, "defect"]),
  ...["available_collateral", "stale_signal", "frequency", "live_market_hip3_unsupported", "position_closed_by_owner", "copy_stopping", "strategy_paused", "user_paused", "platform_paused",
    "strategy_reduce_only", "user_reduce_only", "platform_reduce_only", "fixed_trade_already_claimed"].map((c) => [c, "question"]),
]);
function unclassified(codes) {
  return [...codes].filter((c) => !isAllowed(c) && !c.startsWith("live_risk_") && !CLASSIFIED.has(c)).sort();
}

test("every refusal code the risk gate can emit is expected, an evidence failure, or classified", () => {
  const codes = emittedByRiskGate();
  assert.ok(codes.size > 25, `scan found only ${codes.size} codes`);
  assert.deepEqual(unclassified(codes), [], "a new refusal code: decide whether D16 expects it (isAllowed) or classify it here");
});
test("every refusal reason the engine writes onto a dispatch is expected, an evidence failure, or classified", () => {
  const codes = emittedByEngine();
  for (const c of ["signal_expired", "no_follower_position", "below_min_notional", "merged_into_adjustment"]) assert.ok(codes.has(c) || src("live-worker/copy-live-engine.ts").includes(c), c);
  assert.deepEqual(unclassified(codes), [], "a new refusal reason: decide whether D16 expects it (isAllowed) or classify it here");
});
test("every cap the risk gate can refuse with counts as D16's risk-cap refusal, and nothing classified as a defect does", () => {
  for (const cap of ["max_order", "max_strategy_exposure", "max_user_exposure", "max_coin_exposure"]) {
    assert.ok(emittedByRiskGate().has(cap), `${cap} is no longer emitted`);
    assert.equal(isRiskCap(cap), true, cap);
    assert.equal(isAllowed(cap), true, cap);
  }
  for (const [code, kind] of CLASSIFIED) if (kind === "defect") assert.equal(isAllowed(code), false, `${code} is classified a defect but is on the expected list`);
});
test("every code D16 names is on the expected list: nothing to close, merged, signal age, price, minimum, risk cap", () => {
  for (const code of ["no_follower_position", "merged_into_adjustment", "signal_expired", "price_moved", "below_min_notional", "below_min_after_rounding", "max_order", "max_strategy_exposure"]) assert.equal(isAllowed(code), true, code);
});
test.todo("ASSUMPTION (Paul): available_collateral, stale_signal and frequency are risk-cap-like refusals the gate emits; D16's list names neither, the harness (run.mjs EXPECTED_REFUSALS) treats available_collateral as expected");
test.todo("ASSUMPTION (Paul): the engine retries a cap-refused open (not in PERMANENT) until it is stored as signal_expired, so no dispatch ever carries a cap reason and risk_cap_refusal above stays 0: make a cap refusal final, or count it from the worker log");
