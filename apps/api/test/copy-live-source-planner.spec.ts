import { describe, expect, it } from 'vitest';
import { followerReceiptDigestV1 } from '../src/copy/live/actual-fill-accounting.js';
import { canonicalLiveSourceLegs, parseLiveSourceFill, liveSourceDigest, liveSourceLegId, type LiveSourceFillEvidence } from '../src/copy/live/copy-live-source-evidence.js';
import { combinedCloseFraction, decodeLiveSourceSizingEnvelope, planLiveSourceOrder, type LiveSourcePlanInput } from '../src/copy/live/copy-live-source-planner.js';
import type { LiveSourceSizingEnvelopeV1 } from '../src/copy/live/copy-live-sizing-evidence.js';
import { Dec } from '../src/common/decimal/dec.js';
import { digest } from '../src/copy/copy-live-mandate-evidence.js';
import { captureLivePositionBaseline } from '../src/copy/live/live-position-baseline.js';
import { mapLiveAccountView } from '../src/copy/live/live-account-view.js';
import { settledGenerationExample, sourceSizingExample } from './copy-live-generation-test-utils.js';
const example=sourceSizingExample;
function closeExample(position='90',carry='15',full=false,mode:'fixed'|'ratio'='fixed',ageMs=50,leaderSize?:string):LiveSourcePlanInput{
  const e=structuredClone(example(mode)),history=settledGenerationExample(position),manifest=history.manifest as any,o=(e.sizingBasis as any).observations,b=(e.sizingBasis as any).basis;
  (e as any).now=history.now;(e as any).currentExecutionKey=history.currentExecutionKey;manifest.journals[0].provenance.settingsDigest=e.mandate.settingsDigest;
  manifest.carry[0].carry=carry;manifest.carry[0].revision=2;
  o.follower=history.snapshot;o.generationManifest=manifest;
  const fill=parseLiveSourceFill({tid:2,oid:8,time:e.now-ageMs,coin:'BTC',side:'A',px:'100',sz:leaderSize??(full?'4':'1'),startPosition:'4'}, {network:'testnet',leaderAddress:e.mandate.leaderAddress,from:e.now-Math.max(1000,ageMs+1),to:e.now,receivedAt:e.now,kind:'fills'});
  (e as any).fill=fill;(e as any).leg=canonicalLiveSourceLegs(fill)[0];
  Object.assign(b,{sourceFillId:fill.id,sourceDigest:fill.sourceDigest,leg:'close',fixedTradeClaim:false,carry:{amount:carry,revision:2}});
  if(mode==='ratio'){b.leader=null;o.leader=null;} // a close is not sized by the leader's capital
  Object.assign(b.follower,{positionSize:position,observedAt:history.snapshot.observedAt,completedAt:history.snapshot.completedAt,snapshotDigest:followerReceiptDigestV1(history.snapshot),positionsDigest:liveSourceDigest({BTC:position})});
  Object.assign(b.generation,{positionSize:position,receiptManifestDigest:liveSourceDigest({receipts:manifest.receipts,ledger:manifest.ledger}),positionsDigest:liveSourceDigest({BTC:position})});
  return e;
}
describe('actual source sizing from retained original observations',()=>{
  it('reports a proven flat generation as no follower position, while stale evidence remains unproven',()=>{
    const e=structuredClone(example()), envelope=e.sizingBasis as LiveSourceSizingEnvelopeV1;
    const fill=parseLiveSourceFill({tid:2,oid:8,time:e.now-50,coin:'BTC',side:'A',px:'100',sz:'4',startPosition:'4'},
      {network:'testnet',leaderAddress:e.mandate.leaderAddress,from:e.now-1000,to:e.now,receivedAt:e.now,kind:'fills'});
    const close={...e,fill,leg:canonicalLiveSourceLegs(fill)[0]!};
    Object.assign(envelope.basis,{sourceFillId:fill.id,sourceDigest:fill.sourceDigest,leg:'close',fixedTradeClaim:false});
    // The retained snapshot and independently projected generation both prove
    // zero; no scalar override or old snapshot can grant this terminal reason.
    expect(()=>planLiveSourceOrder(close)).toThrow('no_follower_position');
    expect(()=>planLiveSourceOrder({...close,now:close.now+5001})).toThrow('live_source_sizing_unproven');
    for(const kind of ['carry','dependency','snapshot','generation']){
      const altered=structuredClone(close), retained=altered.sizingBasis as any;
      if(kind==='carry'){retained.basis.carry.amount='1';retained.observations.generationManifest.carry[0].carry='1';}
      if(kind==='dependency')retained.basis.settledDependency={legId:'another-close',certificateDigest:'c'.repeat(64)};
      if(kind==='snapshot')retained.observations.follower.perpEquity='1000';
      if(kind==='generation')retained.basis.generation.positionSize='1';
      expect(()=>planLiveSourceOrder(altered)).toThrow('live_source_sizing_unproven');
    }
  });
  it.each(['fixed','ratio'] as const)('plans conservative %s IOC from actual equity and exact owner budget',mode=>{
    expect(planLiveSourceOrder(example(mode))).toMatchObject({plannerVersion:1,order:{coin:'BTC',side:'B',size:mode==='fixed'?'0.09':'0.1',limitPrice:'100.5',reduceOnly:false,timeInForce:'Ioc'}});
  });
  it('keeps a fixed opening inside the owner budget even at the highest permitted buy fill price',()=>{
    const e=example(),order=planLiveSourceOrder(e).order;
    expect(Dec.from(order.size).mul(order.limitPrice).lte(e.settings.perTradeUsd!)).toBe(true);
    expect(Dec.from(order.size).add('0.01').mul(order.limitPrice).gt(e.settings.perTradeUsd!)).toBe(true);
  });
  it('does not enlarge a reverse fixed sell because its admitted limit is below the mid',()=>{
    const e=example('fixed','reverse'),order=planLiveSourceOrder(e).order;
    expect(order).toMatchObject({side:'A',size:'0.1',limitPrice:'99.5'});
    expect(Dec.from(order.size).mul('100').lte(e.settings.perTradeUsd!)).toBe(true);
  });
  it.each(['scalar','snapshot','source','leader','quote','generation','time','budget','settings','adopt','cursor','fixedClaim','extra'] as const)('rejects %s substitution',kind=>{
    const e=structuredClone(example('ratio')), envelope=e.sizingBasis as LiveSourceSizingEnvelopeV1,b=envelope.basis as any;
    if(kind==='scalar')b.follower.equity='10000';
    if(kind==='snapshot')(envelope.observations.follower as any).perpEquity='10000';
    if(kind==='source')b.sourceDigest='c'.repeat(64);
    if(kind==='leader')b.leader.network='mainnet';
    if(kind==='quote')b.quote.midPrice='1';
    if(kind==='generation')b.generation.positionSize='10';
    if(kind==='time')(e as any).now+=5001;
    if(kind==='budget')b.budgetUsd='1000';
    if(kind==='settings')(e.settings as any).direction='reverse';
    if(kind==='adopt')(e.settings as any).copyStartMode='adopt';
    if(kind==='cursor')e.mandate.activationCursor=new Date(e.fill.providerTime+1);
    if(kind==='fixedClaim')b.fixedTradeClaim=true;
    if(kind==='extra')b.paperCash='1000';
    expect(()=>planLiveSourceOrder(e)).toThrow();
  });
  it('refuses compact-only scalars as sizing evidence',()=>{const e=example();(e as any).sizingBasis=(e.sizingBasis as LiveSourceSizingEnvelopeV1).basis;expect(()=>planLiveSourceOrder(e)).toThrow();});
  it('plans a reduction however old the leader\'s close is (CP-EXE-14-02), where an open of that age is refused',()=>{
    const e=closeExample('90','15',false,'fixed',0);
    const aged=closeExample('90','15',false,'fixed',e.limits.maxSignalAgeSeconds*1000+60_000);
    aged.mandate.activationCursor=new Date(aged.fill.providerTime-1); // the generation started before that close
    expect(planLiveSourceOrder(aged)).toMatchObject({order:{side:'A',size:'33.75',reduceOnly:true}});
    const open=structuredClone(example());(open as any).limits={...open.limits,maxSignalAgeSeconds:1};(open as any).now=open.fill.providerTime+1001;
    expect(()=>planLiveSourceOrder(open)).toThrow('live_source_sizing_unproven');
  });
  it('sizes a ratio open from a leader in the exchange\'s default account mode (local testnet 2026-10-12)',()=>{
    const e=example('ratio') as any,o=e.sizingBasis.observations,b=e.sizingBasis.basis;
    o.leader.accountAbstraction='default';b.leader.snapshotDigest=followerReceiptDigestV1(o.leader);
    expect(planLiveSourceOrder(e).order.size).toBe('0.1');
    // The follower's own snapshot in the default mode is still refused.
    const f=example('ratio') as any,fo=f.sizingBasis.observations,fb=f.sizingBasis.basis;
    fo.follower.accountAbstraction='default';fb.follower.snapshotDigest=followerReceiptDigestV1(fo.follower);
    expect(()=>planLiveSourceOrder(f)).toThrow('live_source_sizing_unproven');
  });
  it('sizes a ratio open from a leader with a HIP-3 position on another collateral (its equity counted); a follower snapshot like it stays refused',()=>{
    const e=example('ratio') as any,o=e.sizingBasis.observations,b=e.sizingBasis.basis,l=o.leader,main=l.dexes[0];
    l.dexes.push({...main,dex:'xyz',perpDexIndex:1,supported:true,collateralToken:9,collateralCoin:'USDE',equity:'1000',rawUsd:'980',marginUsed:'2',withdrawable:'998',exposureUsd:'20',
      crossEquity:'1000',crossMarginUsed:'2',crossExposureUsd:'20',crossMaintenanceMarginUsed:'1'});
    l.positions.push({coin:'xyz:TSLA',dex:'xyz',asset:110000,sizeDecimals:3,size:'0.1',entryPrice:'200',positionValue:'20',unrealizedPnl:'0',marginUsed:'2',leverage:10,leverageType:'cross',maxLeverage:20,fundingSinceOpen:'0',fundingSinceChange:'0'});
    const add=(x:string,y:string)=>Dec.from(x).add(Dec.from(y)).toString();
    Object.assign(l,{perpEquity:add(l.perpEquity,'1000'),totalMarginUsed:add(l.totalMarginUsed,'2'),withdrawable:add(l.withdrawable,'998'),exposureUsd:add(l.exposureUsd,'20')});
    l.coverage.listedDexes.push('xyz');l.coverage.observedOrderDexes.push('xyz');
    b.leader.equity=l.perpEquity;b.leader.snapshotDigest=followerReceiptDigestV1(l);
    expect(l.perpEquity).toBe('2000');expect(planLiveSourceOrder(e).order.size).toBe('0.05');
    expect(()=>mapLiveAccountView({accountId:'leader',strategyId:9,network:'testnet',accountAddress:l.accountAddress},{...l,accountAbstraction:'disabled'},{blocked:false,reason:null},e.now,5000)).toThrow('follower_snapshot_invalid');
  });
  describe('a flip whose close had nothing to close: the leader\'s old side was opened before this copy',()=>{
    // The leader goes from long 2 to short 1: a close leg and an open leg.
    const flip=(e:LiveSourcePlanInput):LiveSourcePlanInput=>{
      const fill=parseLiveSourceFill({tid:2,oid:8,time:e.now-50,coin:'BTC',side:'A',px:'100',sz:'3',startPosition:'2'},{network:'testnet',leaderAddress:e.mandate.leaderAddress,from:e.now-1000,to:e.now,receivedAt:e.now,kind:'fills'});
      Object.assign((e.sizingBasis as any).basis,{sourceFillId:fill.id,sourceDigest:fill.sourceDigest,leg:'open',fixedTradeClaim:true,settledDependency:null});
      return {...e,fill,leg:canonicalLiveSourceLegs(fill).find(l=>l.leg==='open')!};
    };
    it('opens the new side when the follower is flat and no close of the flip was ever journaled, still depending on that close leg',()=>{
      const e=flip(structuredClone(example()));
      expect(planLiveSourceOrder(e)).toMatchObject({dependsOnLegId:liveSourceLegId('mandate',e.fill.id,'close'),order:{side:'A',reduceOnly:false}});
    });
    it('still refuses it while the follower holds the old side (its close must settle first)',()=>{
      expect(()=>planLiveSourceOrder(flip(closeExample('1','0')))).toThrow('live_source_sizing_unproven');
    });
  });
  // D16 (docs/decisions-2026-10-23.md): a long<->short FLIP of the leader is two legs of one fill, a full close of
  // the old side (leg 'close', fraction 1) and an open of the new side that depends on that close (copy-math.ts legsOf).
  describe('D16 flip: a leader fill that crosses zero, long->short and short->long',()=>{
    const flipFill=(e:LiveSourcePlanInput,side:'B'|'A',sz:string,startPosition:string)=>parseLiveSourceFill({tid:2,oid:8,time:e.now-50,coin:'BTC',side,px:'100',sz,startPosition},
      {network:'testnet',leaderAddress:e.mandate.leaderAddress,from:e.now-1000,to:e.now,receivedAt:e.now,kind:'fills'});
    /** `e` re-pointed at one leg of the flip fill (the basis names the fill and the leg it sizes). */
    const asLeg=(e:LiveSourcePlanInput,fill:LiveSourceFillEvidence,leg:'open'|'close'):LiveSourcePlanInput=>{
      Object.assign((e.sizingBasis as any).basis,{sourceFillId:fill.id,sourceDigest:fill.sourceDigest,leg,fixedTradeClaim:leg==='open',settledDependency:null});
      return {...e,fill,leg:canonicalLiveSourceLegs(fill).find(l=>l.leg===leg)!};
    };
    it('long->short (sell 6 from +4) is one full close of the long and one open of 2 short, both with the fill\'s trade key',()=>{
      const fill=flipFill(structuredClone(example()),'A','6','4'),legs=canonicalLiveSourceLegs(fill);
      expect(legs).toMatchObject([{leg:'close',sign:1,size:'4',fraction:'1'},{leg:'open',sign:-1,size:'2',fraction:null}]);
      expect(legs[0]!.tradeKey).toBe(legs[1]!.tradeKey);
    });
    it('short->long (buy 6 from -4) is one full close of the short and one open of 2 long',()=>{
      const fill=flipFill(structuredClone(example()),'B','6','-4');
      expect(canonicalLiveSourceLegs(fill)).toMatchObject([{leg:'close',sign:-1,size:'4',fraction:'1'},{leg:'open',sign:1,size:'2',fraction:null}]);
    });
    it('long->short: the close leg sells the whole long the follower holds, reduce-only, whatever the leader\'s own size',()=>{
      const e=closeExample('80','0',true),fill=flipFill(e,'A','6','4');
      expect(planLiveSourceOrder(asLeg(e,fill,'close'))).toMatchObject({order:{side:'A',size:'80',reduceOnly:true},nextCarry:'0'});
    });
    it('long->short: the open leg sells the new short (not reduce-only) once the follower is flat, naming the close leg it follows',()=>{
      const e=structuredClone(example()),fill=flipFill(e,'A','6','4'),plan=planLiveSourceOrder(asLeg(e,fill,'open'));
      expect(plan).toMatchObject({dependsOnLegId:liveSourceLegId('mandate',fill.id,'close'),order:{side:'A',reduceOnly:false}});
    });
    it('short->long: the open leg buys the new long (not reduce-only) once the follower is flat, naming the close leg it follows',()=>{
      const e=structuredClone(example()),fill=flipFill(e,'B','6','-4'),plan=planLiveSourceOrder(asLeg(e,fill,'open'));
      expect(plan).toMatchObject({dependsOnLegId:liveSourceLegId('mandate',fill.id,'close'),order:{side:'B',reduceOnly:false}});
    });
    it('long->short: the open leg is never planned while the follower still holds the long (its close must settle first)',()=>{
      const e=closeExample('80','0',true);
      expect(()=>planLiveSourceOrder(asLeg(e,flipFill(e,'A','6','4'),'open'))).toThrow('live_source_sizing_unproven');
    });
    it('a reverse copy (direction reverse) of a long->short flip opens the follower\'s LONG: the open leg flips with the direction',()=>{
      const e=structuredClone(example('fixed','reverse')),fill=flipFill(e,'A','6','4');
      expect(planLiveSourceOrder(asLeg(e,fill,'open'))).toMatchObject({order:{side:'B',reduceOnly:false}});
    });
  });
  describe('the exchange\'s 10 USD order minimum (a basis binding exchangeMinimum)',()=>{
    const bind=(e:LiveSourcePlanInput,patch:Record<string,unknown>={})=>{Object.assign((e.sizingBasis as any).basis,{exchangeMinimum:true,...patch});return e;};
    it('rounds a fixed open up to the minimum within the deployment\'s per-trade maximum, else refuses it for good',()=>{
      // 10 USD at a 100.5 buy limit floors to 0.09 (9.05 USD), under the minimum.
      expect(planLiveSourceOrder(example()).order.size).toBe('0.09');
      expect(planLiveSourceOrder(bind(example(),{fixedMaxUsd:'15'})).order).toMatchObject({size:'0.1',limitPrice:'100.5'});
      // Without a maximum above the copy's own 10 USD, 0.1 (10.05 USD) is too much: refused, not sized at 9.05.
      expect(()=>planLiveSourceOrder(bind(example()))).toThrow('below_min_notional');
      expect(()=>planLiveSourceOrder(bind(example(),{fixedMaxUsd:'10.01'}))).toThrow('below_min_notional');
    });
    it('refuses a ratio open under the minimum as below_min_notional and never raises it (a basis binding ratioMinimum, minted since D6, 2026-10-23)',()=>{
      const ratio=(e:LiveSourcePlanInput)=>bind(e,{ratioMinimum:true});
      // Leader 40,000, opens 100 USD; the follower's 100 scales it to 0.25 USD: 0.0025 BTC floors to nothing.
      const large=()=>sourceSizingExample('ratio','same','40000');
      expect(()=>planLiveSourceOrder(ratio(large()))).toThrow('below_min_notional');
      // Leader 2,000: 100 USD scales to 5 USD, 0.05 BTC at 100.5 (5.03 USD): a positive size still under the minimum is refused, not rounded up to 0.1.
      expect(()=>planLiveSourceOrder(ratio(sourceSizingExample('ratio','same','2000')))).toThrow('below_min_notional');
      // A leader small enough to reach the minimum keeps its ratio size.
      expect(planLiveSourceOrder(ratio(sourceSizingExample('ratio','same','500'))).order.size).toBe('0.2');
      // ratioMinimum binds nothing on a fixed basis.
      expect(planLiveSourceOrder(bind(example(),{ratioMinimum:true,fixedMaxUsd:'15'})).order.size).toBe('0.1');
    });
    it('a basis planned before D6 replays exactly as it was planned: exchangeMinimum alone keeps a small ratio size, and the legacy test floor (ratioFloorMaxUsd) still raises it',()=>{
      // exchangeMinimum without ratioMinimum (every ratio basis before 2026-10-23): the small size stands; the risk gate refused it then.
      expect(planLiveSourceOrder(bind(sourceSizingExample('ratio','same','2000'))).order.size).toBe('0.05');
      // No minimum rule at all (older still): the same.
      expect(planLiveSourceOrder(sourceSizingExample('ratio','same','2000')).order.size).toBe('0.05');
      // Stage's retired floor at 15 (COPY_LIVE_TEST_MIN_FLOOR_MAX_USD): the stored basis decodes, and replays to the raised 0.1 (10.05 USD) that was sent.
      const large=()=>sourceSizingExample('ratio','same','40000');
      expect(decodeLiveSourceSizingEnvelope(bind(large(),{ratioFloorMaxUsd:'15'}).sizingBasis).basis).toMatchObject({ratioFloorMaxUsd:'15',exchangeMinimum:true});
      expect(planLiveSourceOrder(bind(large(),{ratioFloorMaxUsd:'15'})).order).toMatchObject({size:'0.1',limitPrice:'100.5',reduceOnly:false});
      expect(()=>planLiveSourceOrder(bind(large(),{ratioFloorMaxUsd:'10.01'}))).toThrow('below_min_notional');
      expect(planLiveSourceOrder(bind(sourceSizingExample('ratio','same','500'),{ratioFloorMaxUsd:'15'})).order.size).toBe('0.2');
      // The preparation never mints the floor any more; the legacy branch is unreachable from a new basis (ratioMinimum wins).
      expect(()=>planLiveSourceOrder(bind(large(),{ratioMinimum:true,ratioFloorMaxUsd:'15'}))).toThrow('below_min_notional');
    });
    it.each([['0.05','0.05','a position under twice the minimum closes in full'],['0.3','0.11','a larger one reduces by the minimum'],
      ['0.15','0.15','a reduction that would leave less than the minimum closes in full']])('a reduction under the minimum (position %s → %s): %s',(position,size)=>{
      // The leader reduces by a quarter (1 of 4): 0.0125 / 0.075 / 0.0375 are each under 10 USD.
      const e=bind(closeExample(position,'0',false,'fixed',50,'1'));
      expect(planLiveSourceOrder(e)).toMatchObject({order:{size,reduceOnly:true},nextCarry:'0'});
      // A basis admitted before the rule replays to its own size.
      expect(Dec.from(planLiveSourceOrder(closeExample(position,'0',false,'fixed',50,'1')).order.size).lt(size)).toBe(true);
    });
  });
  it('reduces only the independently reconstructed generation position, applying a fraction to quantity not already owed',()=>{
    expect(planLiveSourceOrder(closeExample())).toMatchObject({order:{side:'A',size:'33.75',reduceOnly:true},nextCarry:'0'});
  });
  it('retains rounding dust after a subsequent fraction with a genuine partial-fill carry',()=>{
    // Prior desired33.75, actualfilled10 -> remaining80 and owed23.75.
    expect(planLiveSourceOrder(closeExample('80','23.75'))).toMatchObject({order:{size:'37.81',reduceOnly:true},nextCarry:'0.0025'});
  });
  it('plans a paused generation\'s close (a pause stops new risk only), never its open nor a revoked one\'s close',()=>{
    const close=closeExample('80','23.75',true);(close.mandate as any).state='paused';
    expect(planLiveSourceOrder(close)).toMatchObject({order:{size:'80',reduceOnly:true}});
    const open=structuredClone(example());(open.mandate as any).state='paused';
    expect(()=>planLiveSourceOrder(open)).toThrow('live_source_sizing_unproven');
    const revoked=closeExample('80','23.75',true);(revoked.mandate as any).state='revoked';
    expect(()=>planLiveSourceOrder(revoked)).toThrow('live_source_sizing_unproven');
  });
  it('fully closes the actual remaining generation quantity and clears carry',()=>{
    expect(planLiveSourceOrder(closeExample('80','23.75',true))).toMatchObject({order:{size:'80',reduceOnly:true},nextCarry:'0'});
  });
  it.each(['amount','revision','absent','wrongSign'] as const)('refuses close carry/position %s substitution',kind=>{
    const e=closeExample(),b=(e.sizingBasis as any).basis,o=(e.sizingBasis as any).observations;
    if(kind==='amount')b.carry.amount='90';
    if(kind==='revision')b.carry.revision++;
    if(kind==='absent')o.generationManifest.carry=[];
    if(kind==='wrongSign')b.generation.positionSize='-90';
    expect(()=>planLiveSourceOrder(e)).toThrow();
  });
  it.each(['B','A'] as const)('rounds %s limit prices within the original signed slippage bound',side=>{
    const e=side==='B'?example():closeExample(),b=(e.sizingBasis as any).basis,o=(e.sizingBasis as any).observations,mid=side==='B'?'100.005':'100.995';
    b.quote.midPrice=mid;o.quote.quote.midPrice=mid;
    expect(planLiveSourceOrder(e).order.limitPrice).toBe('100.5');
  });
  describe('one adjustment for several same-coin leader legs', () => {
    /** The order's own leg plus `others` earlier legs like it (persisted
     * fills on the same stream), in leader-time order, the own last. */
    function merged(e: LiveSourcePlanInput, others: number, fraction: string | null = null, gapMs = 1) {
      const b = (e.sizingBasis as any).basis, raw = e.fill.raw as Record<string, unknown>;
      const fills = Array.from({ length: others }, (_, i) => parseLiveSourceFill({ ...raw, tid: 100 + i, oid: 200 + i, time: e.fill.providerTime - (others - i) * gapMs,
        ...(fraction === '1' ? { sz: raw.startPosition } : {}) }, { network: e.fill.network, leaderAddress: e.fill.leaderAddress, from: e.now - 600_000, to: e.now, receivedAt: e.now, kind: 'fills' }));
      const entry = (fill: LiveSourceFillEvidence) => { const leg = canonicalLiveSourceLegs(fill)[0]!;
        return { sourceFillId: fill.id, sourceDigest: fill.sourceDigest, providerTime: fill.providerTime, sign: leg.sign, size: leg.size, px: fill.px, fraction: leg.fraction }; };
      b.merged = { members: [...fills.map(entry), entry(e.fill)] };
      (e as any).members = fills;
      return e;
    }
    it('sizes five same-side opens as one order of their summed leader notional', () => {
      const single = planLiveSourceOrder(example('ratio')).order.size;
      expect(planLiveSourceOrder(merged(example('ratio'), 4)).order).toMatchObject({ size: Dec.from(single).mul(5).toString(), side: 'B', reduceOnly: false });
    });
    it('closes the combined fraction 1 - (1 - f1)(1 - f2) of what is held, and a full close fully', () => {
      expect(combinedCloseFraction(['0.25', '0.25']).toString()).toBe('0.4375');
      expect(combinedCloseFraction(['0.5', '1']).toString()).toBe('1');
      // Owed 15, then 0.4375 of the other 75: 47.8125, floored at the lot.
      expect(planLiveSourceOrder(merged(closeExample('90', '15', false, 'ratio'), 1))).toMatchObject({ order: { size: '47.81', reduceOnly: true }, nextCarry: '0.0025' });
      expect(planLiveSourceOrder(merged(closeExample('90', '15', false, 'ratio'), 1, '1'))).toMatchObject({ order: { size: '90', reduceOnly: true }, nextCarry: '0' });
    });
    it('refuses a merged leg older than the policy\'s signal age, though the order\'s own leg is fresh', () => {
      const limit = example('ratio').limits.maxSignalAgeSeconds * 1000, fresh = (gap: number) => {
        const e = structuredClone(example('ratio')); (e.mandate as any).activationCursor = new Date(e.now - 10 * limit); return merged(e, 1, null, gap); };
      // The own leg is 500 ms old; the other one limit - 1 ms, then limit + 1 ms.
      expect(planLiveSourceOrder(fresh(limit - 501)).order.size).toBe(Dec.from(planLiveSourceOrder(example('ratio')).order.size).mul(2).toString());
      expect(() => planLiveSourceOrder(fresh(limit - 499))).toThrow('live_source_sizing_unproven');
    });
    it.each(['larger size', 'other price', 'other time', 'other digest'] as const)('refuses a merged leg whose basis differs from its persisted fill (%s)', kind => {
      const e = merged(example('ratio'), 2), member = (e.sizingBasis as any).basis.merged.members[0];
      if (kind === 'larger size') member.size = '50';
      if (kind === 'other price') member.px = '101';
      if (kind === 'other time') member.providerTime -= 1;
      if (kind === 'other digest') member.sourceDigest = 'e'.repeat(64);
      expect(() => planLiveSourceOrder(e)).toThrow('live_source_sizing_unproven');
    });
    it('refuses a merged basis without its persisted legs, with extra ones, or a leg of another leader', () => {
      expect(() => planLiveSourceOrder({ ...merged(example('ratio'), 2), members: undefined })).toThrow('live_source_sizing_unproven');
      const extra = merged(example('ratio'), 2);
      expect(() => planLiveSourceOrder({ ...extra, members: [...extra.members!, extra.fill] })).toThrow('live_source_sizing_unproven');
      const foreign = merged(example('ratio'), 1), raw = foreign.members![0]!.raw;
      const other = parseLiveSourceFill(raw, { network: 'testnet', leaderAddress: `0x${'66'.repeat(20)}`, from: foreign.now - 1000, to: foreign.now, receivedAt: foreign.now, kind: 'fills' });
      (foreign.sizingBasis as any).basis.merged.members[0] = { ...(foreign.sizingBasis as any).basis.merged.members[0], sourceFillId: other.id, sourceDigest: other.sourceDigest };
      expect(() => planLiveSourceOrder({ ...foreign, members: [other] })).toThrow('live_source_sizing_unproven');
    });
    it.each(['fixed', 'missing own leg', 'own leg not newest', 'other side', 'unsorted', 'before cursor'] as const)('refuses a merged basis with %s', kind => {
      const e = merged(example(kind === 'fixed' ? 'fixed' : 'ratio'), 2), members = (e.sizingBasis as any).basis.merged.members;
      if (kind === 'missing own leg') members[2].sourceDigest = 'e'.repeat(64);
      if (kind === 'own leg not newest') members[1].providerTime = e.fill.providerTime + 1;
      if (kind === 'other side') members[1].sign = -members[1].sign;
      if (kind === 'unsorted') { [members[0], members[1]] = [members[1], members[0]]; }
      if (kind === 'before cursor') members[0].providerTime = e.mandate.activationCursor!.getTime();
      expect(() => planLiveSourceOrder(e)).toThrow('live_source_sizing_unproven');
    });
  });
});

/** The planner fixture on a MAINNET execution account (every execution-side
 * observation relabelled and its digests recomputed), copying a leader on
 * `sourceNetwork`. */
function onMainnetAccount(mode: 'fixed' | 'ratio', sourceNetwork: 'testnet' | 'mainnet'): LiveSourcePlanInput {
  const e = structuredClone(example(mode)) as LiveSourcePlanInput & { mandate: Record<string, unknown> };
  const intent = { ...(e.mandate.intent as Record<string, unknown>), network: 'mainnet', sourceNetwork };
  Object.assign(e.mandate, { network: 'mainnet', sourceNetwork, intent, intentDigest: digest(intent) });
  const envelope = JSON.parse(JSON.stringify(e.sizingBasis), (key, value) => key === 'network' && value === 'testnet' ? 'mainnet' : value) as LiveSourceSizingEnvelopeV1;
  const b = envelope.basis as any, o = envelope.observations, key = e.currentExecutionKey.replace(/^testnet:/, 'mainnet:');
  const baseline = captureLivePositionBaseline({ mandateId: 'mandate', accountId: 'account', strategyId: 9, firstExecutionKey: key, network: 'mainnet', accountAddress: o.follower.accountAddress }, o.follower, e.now);
  (o.generationManifest as any).baseline = baseline;
  b.generation.baselineDigest = baseline.baselineDigest; b.follower.snapshotDigest = followerReceiptDigestV1(o.follower);
  if (o.leader) b.leader.snapshotDigest = followerReceiptDigestV1(o.leader);
  const fill = parseLiveSourceFill({ tid: 1, oid: 7, time: e.now - 500, coin: 'BTC', side: 'B', px: '100', sz: '1', startPosition: '0' },
    { network: sourceNetwork, leaderAddress: e.mandate.leaderAddress, from: e.now - 1000, to: e.now, receivedAt: e.now, kind: 'fills' });
  Object.assign(b, { sourceFillId: fill.id, sourceDigest: fill.sourceDigest });
  return { ...e, sizingBasis: envelope, currentExecutionKey: key, fill, leg: canonicalLiveSourceLegs(fill)[0]! };
}
const sourceReference = (e: LiveSourcePlanInput, network: 'testnet' | 'mainnet', ratio: boolean) => ({ network, leaderAddress: e.mandate.leaderAddress,
  leaderEquity: ratio ? '1000' : null, leaderEquityObservedAt: ratio ? e.now - 30000 : null, midPrice: '100', midObservedAt: e.now - 2000, maxDeviationBps: '500' });
describe('the source reference follows the execution network', () => {
  it.each(['fixed', 'ratio'] as const)('plans a mainnet leader %s open on a mainnet account with no reference (the leader snapshot sizes ratio)', mode => {
    const e = onMainnetAccount(mode, 'mainnet');
    expect(planLiveSourceOrder(e)).toMatchObject({ order: { coin: 'BTC', side: 'B', size: mode === 'fixed' ? '0.09' : '0.1', limitPrice: '100.5' } });
    expect((planLiveSourceOrder(e).sizingBasis.basis as any).network).toBe('mainnet');
  });
  it('refuses a source reference for a mainnet leader on a mainnet account', () => {
    const e = onMainnetAccount('fixed', 'mainnet');
    (e.sizingBasis as any).basis.sourceReference = sourceReference(e, 'mainnet', false);
    expect(() => planLiveSourceOrder(e)).toThrow('live_source_sizing_unproven');
  });
  it('still requires the mainnet reference for a mainnet leader on a testnet account', () => {
    const e = structuredClone(example('fixed')) as LiveSourcePlanInput & { mandate: Record<string, unknown> };
    const intent = { ...(e.mandate.intent as Record<string, unknown>), sourceNetwork: 'mainnet' };
    Object.assign(e.mandate, { sourceNetwork: 'mainnet', intent, intentDigest: digest(intent) });
    const fill = parseLiveSourceFill({ tid: 1, oid: 7, time: e.now - 500, coin: 'BTC', side: 'B', px: '100', sz: '1', startPosition: '0' },
      { network: 'mainnet', leaderAddress: e.mandate.leaderAddress, from: e.now - 1000, to: e.now, receivedAt: e.now, kind: 'fills' });
    const b = (e.sizingBasis as any).basis;
    Object.assign(b, { sourceFillId: fill.id, sourceDigest: fill.sourceDigest });
    const plan = { ...e, fill, leg: canonicalLiveSourceLegs(fill)[0]! };
    expect(() => planLiveSourceOrder(plan)).toThrow('live_source_sizing_unproven');
    b.sourceReference = sourceReference(e, 'testnet', false); // labelled with the execution network, not the source
    expect(() => planLiveSourceOrder(plan)).toThrow('live_source_sizing_unproven');
    b.sourceReference = sourceReference(e, 'mainnet', false);
    expect(planLiveSourceOrder(plan).order).toMatchObject({ side: 'B', size: '0.09' });
  });
  it.each(['basis', 'market', 'follower', 'quote', 'key'] as const)('refuses a testnet %s on a mainnet account', kind => {
    const e = onMainnetAccount('fixed', 'mainnet'), b = (e.sizingBasis as any).basis, o = (e.sizingBasis as any).observations;
    if (kind === 'basis') b.network = 'testnet';
    if (kind === 'market') { b.market.network = 'testnet'; o.quote.market.network = 'testnet'; o.quote.quote.market.network = 'testnet'; }
    if (kind === 'follower') b.follower.network = 'testnet';
    if (kind === 'quote') o.quote.network = 'testnet';
    expect(() => planLiveSourceOrder(kind === 'key' ? { ...e, currentExecutionKey: e.currentExecutionKey.replace(/^mainnet:/, 'testnet:') } : e)).toThrow('live_source_sizing_unproven');
  });
});
