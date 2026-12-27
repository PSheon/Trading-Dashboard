import { describe, expect, it } from 'vitest';
import { assessLiveAccountRisk, type LiveAccountRiskInput } from '../src/copy/live/live-account-risk.js';
import { buildOrderAction, type LiveOrderIntent } from '../src/copy/live/live-order.js';
import { fixture, reservation } from './copy-live-risk-test-utils.js';

// D16 (docs/decisions-2026-10-23.md): the two scenarios still owed on mainnet, here proven on the pure live risk
// assessment (src/copy/live/live-account-risk.ts, the last gate before an order is signed):
//   - a risk-cap REJECTION: an order that would exceed a cap is refused with the cap's own reason code, and nothing
//     else changes (the assessment is pure: no input is touched, the answer is a frozen { ok: false, reason });
//   - the flip's two legs under the same gate: the new side may open only on a flat follower, a reduction is never
//     refused by a cap.
// Fixtures are the ones copy-live-account-risk.spec.ts uses (copy-live-risk-test-utils.ts).
function edit(f: LiveAccountRiskInput, change: (value: any) => void): LiveAccountRiskInput { const value = structuredClone(f); change(value); return value; }
function updateIntent(f: LiveAccountRiskInput, change: Partial<LiveOrderIntent>) {
  return edit(f, v => { Object.assign(v.intent, change); v.action = buildOrderAction(v.intent); v.reservations.own = reservation(v.intent); });
}
/** The follower holds `size` BTC (negative: short) worth `value`. */
function holding(f: LiveAccountRiskInput, size: string, value = '100', margin = '10') {
  return edit(f, v => {
    const s = v.accountSource.snapshot;
    s.positions = [{ coin: 'BTC', dex: '', asset: 0, sizeDecimals: 2, size, entryPrice: '100', positionValue: value, unrealizedPnl: '0', marginUsed: margin,
      leverage: 10, leverageType: 'cross', maxLeverage: 20, fundingSinceOpen: '0', fundingSinceChange: '0' }];
    s.exposureUsd = value; s.totalMarginUsed = margin; s.withdrawable = '90';
    Object.assign(s.dexes[0], { exposureUsd: value, marginUsed: margin, crossExposureUsd: value, crossMarginUsed: margin, withdrawable: '90' });
  });
}
/** The leader's reduce-only leg: `side` closes what the follower holds; no signal (a reduction is not a signal that ages). */
const closing = (f: LiveAccountRiskInput, side: 'A' | 'B', size = '1') => edit(updateIntent(f, { reduceOnly: true, side, size }), v => { v.signal = null; v.reservations.own.marginUsd = '0'; });
/** The leader's open leg on `side`. */
const opening = (f: LiveAccountRiskInput, side: 'A' | 'B') => edit(updateIntent(f, { side }), v => { v.signal.leaderSide = side; });

describe('D16 risk-cap rejection: an order over a cap is refused with the cap\'s reason, state unchanged', () => {
  // [what is exceeded, how, the reason the live path emits]. The caps: copy-risk.ts / live-account-risk.ts.
  const caps = [
    ['one order above the per-order cap', (v: any) => { v.policy.limits.maxOrderNotionalUsd = 99; }, 'max_order'],
    ['the strategy above its own exposure cap', (v: any) => { v.strategy.settings.maxTotalExposureUsd = 99; }, 'max_strategy_exposure'],
    ['the strategy above equity x leverage', (v: any) => { const snap = v.accountSource.snapshot; snap.perpEquity = '9'; snap.withdrawable = '9'; Object.assign(snap.dexes[0], { equity: '9', rawUsd: '9', crossEquity: '9', withdrawable: '9' }); }, 'max_strategy_exposure'],
    ['the user above the all-coins cap (other copies counted)', (v: any) => { v.userExposureProof.otherAccountsExposureUsd = '249901'; }, 'max_user_exposure'],
    ['the user above the one-coin cap (other copies counted)', (v: any) => { v.userExposureProof.otherAccountsExposureUsd = '100001'; v.userExposureProof.otherAccountsCoinExposureUsd = '99901'; }, 'max_coin_exposure'],
  ] as const;
  it.each(caps)('%s', (_what, exceed, reason) => {
    const f = edit(fixture(), exceed), before = JSON.stringify(f), result = assessLiveAccountRisk(f);
    expect(result).toEqual({ ok: false, reason });
    expect(Object.isFrozen(result)).toBe(true);
    // Nothing moved: the input (intent, action, own reservation, snapshot) is exactly as it was, and no sizing was kept.
    expect(JSON.stringify(f)).toBe(before);
    expect(assessLiveAccountRisk(f)).toEqual(result);
  });
  it.each([
    ['the per-order cap', (v: any) => { v.policy.limits.maxOrderNotionalUsd = 100; }],
    ['the strategy cap', (v: any) => { v.strategy.settings.maxTotalExposureUsd = 100; }],
    ['the user cap', (v: any) => { v.userExposureProof.otherAccountsExposureUsd = '249900'; }],
    ['the coin cap', (v: any) => { v.userExposureProof.otherAccountsExposureUsd = '99900'; v.userExposureProof.otherAccountsCoinExposureUsd = '99900'; }],
  ] as const)('an order exactly at %s is admitted (the cap is inclusive)', (_what, atCap) => {
    expect(assessLiveAccountRisk(edit(fixture(), atCap))).toMatchObject({ ok: true });
  });
  it('the live path never shrinks an order to fit a cap: the wire order is as planned or refused whole', () => {
    const result = assessLiveAccountRisk(edit(fixture(), v => { v.strategy.settings.maxTotalExposureUsd = 60; }));
    expect(result).toEqual({ ok: false, reason: 'max_strategy_exposure' });
  });
  it('the same cap rejects both sides of a flip\'s new leg (a short and a long), each on a flat follower', () => {
    for (const side of ['A', 'B'] as const) {
      const f = edit(opening(fixture(), side), v => { v.strategy.settings.maxTotalExposureUsd = 99; });
      expect(assessLiveAccountRisk(f)).toEqual({ ok: false, reason: 'max_strategy_exposure' });
    }
  });
  it('an open is refused whole for the first cap it meets even when several are exceeded (one stable reason per order)', () => {
    const f = edit(fixture(), v => { v.policy.limits.maxOrderNotionalUsd = 99; v.strategy.settings.maxTotalExposureUsd = 99; v.userExposureProof.otherAccountsExposureUsd = '249901'; });
    expect(assessLiveAccountRisk(f)).toEqual({ ok: false, reason: 'max_order' });
  });
});

describe('D16 open questions (design decisions for Paul, not asserted either way)', () => {
  // ASSUMPTION (needs Paul's decision). live-account-risk.ts ends every order, a reduce-only close included, with
  // `available >= requiredMargin + orderFee`. A close needs no margin (requiredMargin = 0) but still needs its fee buffer
  // free: with withdrawable 0 the close is refused as `available_collateral`, though the copy-risk.ts contract says a
  // reduction is never refused by a cap. Whether a close may be sent on a fully margined account (the exchange takes the
  // fee from the account value) is a real-money behaviour that only testnet can settle.
  it.todo('a reduce-only close on an account with no withdrawable collateral: sent (fee out of the released margin) or refused as available_collateral?');
  // ASSUMPTION (needs Paul's decision). An open refused by a cap is not in the engine's PERMANENT set
  // (live-worker/copy-live-engine.ts), so it is retried each pass until its signal ages out and is then stored as
  // `signal_expired` (the cap reason survives only in the worker log line). The D16 verdict script counts a risk-cap
  // refusal only from a refused dispatch whose reason is the cap, which that path never writes. Needs a database
  // (copy-live-engine.spec.ts style); pending the decision whether a cap refusal is final.
  it.todo('engine: an open refused with max_strategy_exposure / max_user_exposure / max_coin_exposure / max_order is stored refused with that reason (D16 risk_cap_refusal), not retried into signal_expired');
  // The engine's flip ordering (the open leg waits for its close, flip_close_not_settled, nothing-to-close) is covered
  // by copy-live-e2e.spec.ts (the nothing-to-close flip) and needs the database for the other branches.
  it.todo('engine: short->long flip with a settled close: the open leg is sent only after the close leg settled');
  it.todo('engine: a flip whose close leg was refused for a reason other than no_follower_position refuses the open leg as flip_close_not_settled');
});

describe('D16 flip under the risk gate: close the old side first, open the new side on a flat follower', () => {
  it.each([['long->short', '1', 'A'], ['short->long', '-1', 'B']] as const)('%s: an unflagged order against the held side is refused (the open leg cannot skip the close)', (_flip, held, side) => {
    expect(assessLiveAccountRisk(opening(holding(fixture(), held), side))).toEqual({ ok: false, reason: 'reduce_only_required' });
  });
  it.each([['long->short', '1', 'A', 'B'], ['short->long', '-1', 'B', 'A']] as const)('%s: the close leg (reduce-only) passes, the open leg then passes on the flat follower', (_flip, held, closeSide, openSide) => {
    expect(assessLiveAccountRisk(closing(holding(fixture(), held), closeSide))).toMatchObject({ ok: true, requiredMarginUsd: '0' });
    expect(assessLiveAccountRisk(opening(fixture(), openSide === 'B' ? 'A' : 'B'))).toMatchObject({ ok: true });
  });
  it.each([['a long', '1', 'A'], ['a short', '-1', 'B']] as const)('a reduction of %s is not refused by any cap, pause control, blocked coin or order rate', (_what, held, side) => {
    const f = edit(closing(holding(fixture(), held), side), v => {
      v.policy.limits.maxOrderNotionalUsd = 10; v.strategy.settings.maxTotalExposureUsd = 1; v.userExposureProof.otherAccountsExposureUsd = '999999999';
      v.userExposureProof.otherAccountsCoinExposureUsd = '999999999'; v.userExposureProof.ordersLastMinuteExcludingOwn = 1000; v.policy.limits.blockedCoins = ['BTC'];
      v.controls.platform.pauseNewRisk = true; v.controls.user.reduceOnly = true;
    });
    expect(assessLiveAccountRisk(f)).toMatchObject({ ok: true, requiredMarginUsd: '0' });
  });
  it('a reduction bigger than what the follower holds is refused, never turned into a flip by itself', () => {
    expect(assessLiveAccountRisk(closing(holding(fixture(), '1'), 'A', '1.01'))).toEqual({ ok: false, reason: 'reduce_size_exceeded' });
    expect(assessLiveAccountRisk(closing(holding(fixture(), '-1'), 'B', '1.01'))).toEqual({ ok: false, reason: 'reduce_size_exceeded' });
  });
  it('a reduction on the wrong side of what is held is refused', () => {
    expect(assessLiveAccountRisk(closing(holding(fixture(), '1'), 'B'))).toEqual({ ok: false, reason: 'reduce_direction_mismatch' });
    expect(assessLiveAccountRisk(closing(fixture(), 'A'))).toEqual({ ok: false, reason: 'reduce_direction_mismatch' });
  });
});
