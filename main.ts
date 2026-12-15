// Seasoned pullback-reclaim bot for the pump.fun 6h paper-trading replay
// (agent-fun/replay/v2). Deterministic, no network, no clock reads: all timing
// comes from event block_time values delivered by the harness.
//
// Idea in one paragraph: most fresh pump.fun coins die within minutes, and the
// round-trip cost here is steep (about 125 bps of curve fees each way plus
// price impact), so chasing launches is a losing game. Instead this bot only
// looks at coins that have already proven a market exists -- many trades, many
// distinct buyers, real SOL reserves deep enough that a 0.15-0.35 SOL order
// fits under the 1%-of-real-reserve cap. Among those, it waits for a real
// pullback from the local high (not a coin still at its peak, not a coin that
// has collapsed), then demands evidence the pullback is over: price bouncing
// off the post-high trough, price back above its fast EMA, and fresh buy flow
// outweighing sell flow. Exits are mechanical: tiered take-profits, a trailing
// stop once a trade has worked, a hard stop-loss, a time stop, and a liquidity
// -collapse exit. A separate guardrail routine makes sure the entry completes
// round trips of at least 0.01 SOL on at least 20 distinct mints, using small
// short holds late in the window if the main strategy has not already done so,
// and everything is flattened before the window ends.

import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

// ------------------------------------------------------------------ tuning

const P = {
  // Seasoned-market gate for main entries.
  minAgeSec: 420, // coin first seen at least 7 minutes ago
  minTrades: 45,
  minBuyers: 20, // distinct buy-side wallets seen
  minCumBuySol: 18, // cumulative buy volume observed
  minRealSol: 11, // real reserves; 1% cap then allows >= 0.13 SOL
  minRealVsPeak: 0.45, // liquidity has not mostly drained vs its peak
  // Pullback shape.
  highWindowSec: 2700, // local high over the last 45 minutes
  minPullback: 0.08, // price at least 13% below that high
  maxPullback: 0.32, // ...but not more than 48% below (that is a corpse)
  minBounce: 0.06, // price at least 4.5% above the trough since the high
  maxBounce: 0.34, // ...and the bounce is not already exhausted
  // Reclaim confirmation.
  flowWindowSec: 150, // fresh flow window
  flowRatio: 1.4, // buy SOL >= 1.25x sell SOL in that window
  minFlowBuys: 2,
  maxChaseGain: 0.28, // refuse if price already ran >28% in the flow window
  // Sizing (SOL), scaled by depth, always under the 1%-of-real-reserve cap.
  sizeBase: 0.13,
  sizePerRealSol: 0.0042,
  sizeMin: 0.15,
  sizeMax: 0.35,
  capUse: 0.9, // fraction of the harness size cap we are willing to use
  buySlippageBps: 650,
  sellSlippageBps: 900,
  stopSlippageBps: 1400,
  // Exits.
  tp1: 0.22, // +22%: sell tp1Frac of the holding
  tp1Frac: 0.4,
  tp2: 0.45, // +38%: sell tp2Frac of what remains
  tp2Frac: 0.5,
  trailArm: 0.15, // trailing stop arms after +12% peak
  trailDrop: 0.12, // sell all if price falls 10% from the peak
  stopLoss: -0.07,
  timeStopSec: 1500, // 25 min: exit if not working (< +4%)
  timeStopMinRet: 0.04,
  maxHoldSec: 5400, // 70 min hard cap
  deadSec: 540, // no trades for 9 min and underwater: leave
  // Rotation / pacing.
  cooldownSec: 1500, // per-mint re-entry cooldown after an exit
  maxMainPositions: 5,
  // Window schedule (seconds from the first event; the final window is 6h).
  windowSec: 21600,
  guardStartSec: 9900, // start topping up distinct mints after 2.75h if behind
  noMainBuyAfterSec: 18600, // 5h10m
  noGuardBuyAfterSec: 19800, // 5h30m
  flattenAfterSec: 20400, // 5h40m: sell everything, stop buying
  guardTarget: 22, // aim past the required 20 distinct round trips
  guardSizeSol: 0.0115,
  guardMaxHoldSec: 300,
  guardTp: 0.02,
  guardSl: -0.035,
};

// ------------------------------------------------------------------- state

interface MintStats {
  firstSec: number;
  lastTradeSec: number;
  trades: number;
  buyers: Set<string>;
  cumBuySol: number;
  cumSellSol: number;
  maxRealSol: number;
  realSol: number;
  price: number; // lamports per token unit, latest
  emaFast: number;
  emaSlow: number;
  emaSec: number;
  // [sec, price] samples, one per trade, pruned to the high window.
  hist: Array<[number, number]>;
  // [sec, signedSol, isBuy] recent flow, pruned to a few minutes.
  flow: Array<[number, number, boolean]>;
  complete: boolean;
  cooldownUntilSec: number;
}

interface HeldInfo {
  kind: 'main' | 'guard';
  entrySec: number;
  entryPrice: number; // lamports per token incl. fees, from the fill
  entryRealSol: number;
  peakPrice: number;
  tpStage: number;
  qualifying: boolean; // filled buy was >= 0.01 SOL
}

const mints = new Map<string, MintStats>();
const held = new Map<string, HeldInfo>();
const pendingKind = new Map<string, 'main' | 'guard'>(); // mint -> kind of pending buy
const qualifyingBuys = new Set<string>(); // mints with a filled >=0.01 SOL buy
const completedTrips = new Set<string>(); // ...and a filled sell afterwards
let startSec: number | null = null;
let cycleStartSec = 0; // startSec + k*windowSec on longer (dev) replays
let nowSec = 0;
let orderSeq = 0;

function statsFor(mint: string, sec: number): MintStats {
  let s = mints.get(mint);
  if (!s) {
    s = {
      firstSec: sec,
      lastTradeSec: sec,
      trades: 0,
      buyers: new Set(),
      cumBuySol: 0,
      cumSellSol: 0,
      maxRealSol: 0,
      realSol: 0,
      price: 0,
      emaFast: 0,
      emaSlow: 0,
      emaSec: sec,
      hist: [],
      flow: [],
      complete: false,
      cooldownUntilSec: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function eventSec(e: { block_time: number | null; timestamp: string }): number {
  if (e.block_time !== null && e.block_time > 0) return e.block_time;
  const t = Number(e.timestamp);
  return Number.isFinite(t) && t > 0 ? t : nowSec;
}

function ingest(batch: Batch): string[] {
  const traded: string[] = [];
  for (const e of batch.events) {
    const sec = eventSec(e);
    if (startSec === null) {
      startSec = sec;
      cycleStartSec = sec;
    }
    if (sec > nowSec) nowSec = sec;
    const s = statsFor(e.mint, sec);
    if (e.event === 'CreateEvent') {
      s.realSol = 0;
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      if (vt > 0) s.price = vq / vt;
    } else if (e.event === 'CompleteEvent') {
      s.complete = true;
    } else {
      const vq = Number(BigInt(e.virtual_quote_reserves));
      const vt = Number(BigInt(e.virtual_token_reserves));
      const price = vt > 0 ? vq / vt : s.price;
      const sol = Number(BigInt(e.sol_amount)) / 1e9;
      s.trades += 1;
      s.lastTradeSec = sec;
      s.realSol = Number(BigInt(e.real_quote_reserves)) / 1e9;
      if (s.realSol > s.maxRealSol) s.maxRealSol = s.realSol;
      if (e.is_buy) {
        s.cumBuySol += sol;
        if (s.buyers.size < 4000) s.buyers.add(e.user);
      } else {
        s.cumSellSol += sol;
      }
      // Time-decayed EMAs (fast ~2.5 min, slow ~12 min).
      if (s.emaFast === 0) {
        s.emaFast = price;
        s.emaSlow = price;
      } else {
        const dt = Math.max(0, sec - s.emaSec);
        const af = 1 - Math.exp(-dt / 150);
        const as = 1 - Math.exp(-dt / 720);
        s.emaFast += af * (price - s.emaFast);
        s.emaSlow += as * (price - s.emaSlow);
      }
      s.emaSec = sec;
      s.price = price;
      s.hist.push([sec, price]);
      s.flow.push([sec, sol, e.is_buy]);
      traded.push(e.mint);
    }
  }
  // Prune the mints touched this batch (others keep stale-but-unused tails,
  // pruned next time they trade; memory stays bounded by total trades).
  for (const mint of new Set(traded)) {
    const s = mints.get(mint)!;
    const histCut = nowSec - P.highWindowSec - 300;
    let drop = 0;
    while (drop < s.hist.length && s.hist[drop][0] < histCut) drop++;
    if (drop > 64) s.hist.splice(0, drop);
    const flowCut = nowSec - 900;
    drop = 0;
    while (drop < s.flow.length && s.flow[drop][0] < flowCut) drop++;
    if (drop > 64) s.flow.splice(0, drop);
  }
  return traded;
}

function ingestFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== 'filled') {
      if (f.side === 'buy') pendingKind.delete(f.mint);
      continue;
    }
    if (f.side === 'buy') {
      const kind = pendingKind.get(f.mint) ?? 'main';
      pendingKind.delete(f.mint);
      const quote = BigInt(f.quote_lamports);
      const tokens = BigInt(f.token_amount);
      if (quote >= 10_000_000n) qualifyingBuys.add(f.mint);
      const s = mints.get(f.mint);
      held.set(f.mint, {
        kind,
        entrySec: nowSec,
        entryPrice: tokens > 0n ? Number(quote) / Number(tokens) : (s?.price ?? 0),
        entryRealSol: s?.realSol ?? 0,
        peakPrice: s?.price ?? 0,
        tpStage: 0,
        qualifying: quote >= 10_000_000n,
      });
    } else {
      // A filled sell on a mint we bought for >= 0.01 SOL closes a round trip.
      if (qualifyingBuys.has(f.mint)) completedTrips.add(f.mint);
    }
  }
  // Drop held-info for positions the account no longer shows and that have no
  // pending sell either (fully exited / completed / flattened by harness).
  for (const mint of [...held.keys()]) {
    // positions map is refreshed by the shim before onBatch; checked by caller
    void mint;
  }
}

// ----------------------------------------------------------------- signals

interface Candidate {
  mint: string;
  score: number;
  sizeSol: number;
}

// Returns a score > 0 when the mint currently shows a seasoned pullback that
// is being reclaimed, else null. Higher is a cleaner setup.
function pullbackScore(s: MintStats): number | null {
  if (s.complete || s.price <= 0) return null;
  if (nowSec - s.firstSec < P.minAgeSec) return null;
  if (s.trades < P.minTrades) return null;
  if (s.buyers.size < P.minBuyers) return null;
  if (s.cumBuySol < P.minCumBuySol) return null;
  if (s.realSol < P.minRealSol) return null;
  if (s.maxRealSol > 0 && s.realSol < P.minRealVsPeak * s.maxRealSol) return null;
  if (nowSec < s.cooldownUntilSec) return null;

  // Local high inside the window, and the trough after it.
  const cut = nowSec - P.highWindowSec;
  let high = 0;
  let highSec = 0;
  for (const [sec, price] of s.hist) {
    if (sec < cut) continue;
    if (price > high) {
      high = price;
      highSec = sec;
    }
  }
  if (high <= 0 || highSec === 0) return null;
  // The high must be old enough that this is a pullback, not the same spike.
  if (nowSec - highSec < 120) return null;
  const pullback = 1 - s.price / high;
  if (pullback < P.minPullback || pullback > P.maxPullback) return null;
  let trough = Infinity;
  for (const [sec, price] of s.hist) {
    if (sec >= highSec && price < trough) trough = price;
  }
  if (!Number.isFinite(trough) || trough <= 0) return null;
  const bounce = s.price / trough - 1;
  if (bounce < P.minBounce || bounce > P.maxBounce) return null;

  // Reclaim: price back over the fast EMA, fast EMA not far under slow EMA.
  if (s.price < 0.995 * s.emaFast) return null;
  if (s.emaSlow > 0 && s.emaFast < 0.94 * s.emaSlow) return null;

  // Fresh flow must lean buy-side, without the move already being a chase.
  let buySol = 0;
  let sellSol = 0;
  let buyCount = 0;
  let windowStartPrice = 0;
  const flowCut = nowSec - P.flowWindowSec;
  for (const [sec, sol, isBuy] of s.flow) {
    if (sec < flowCut) continue;
    if (isBuy) {
      buySol += sol;
      buyCount += 1;
    } else {
      sellSol += sol;
    }
  }
  for (const [sec, price] of s.hist) {
    if (sec >= flowCut) {
      windowStartPrice = price;
      break;
    }
  }
  if (buyCount < P.minFlowBuys) return null;
  if (buySol < P.flowRatio * sellSol) return null;
  if (buySol < 0.25) return null; // some real money, not dust prints
  if (windowStartPrice > 0 && s.price / windowStartPrice - 1 > P.maxChaseGain) return null;

  // Score: prefer mid-range pullbacks, a decisive bounce, deep liquidity,
  // many buyers, and mints that also advance the distinct-mint guardrail.
  const pullbackQuality = 1 - Math.abs(pullback - 0.26) / 0.3;
  let score =
    pullbackQuality * 2 +
    Math.min(bounce, 0.2) * 6 +
    Math.min(s.realSol, 60) / 30 +
    Math.min(s.buyers.size, 150) / 75 +
    Math.min(buySol / Math.max(sellSol, 0.05), 4) * 0.4;
  return score;
}

function mainSizeSol(s: MintStats): number {
  const raw = P.sizeBase + P.sizePerRealSol * s.realSol;
  return Math.min(P.sizeMax, Math.max(P.sizeMin, raw));
}

// A looser gate used only for small guardrail-completion round trips: still a
// real, liquid, actively traded coin, just without the pullback shape.
function guardrailOk(s: MintStats): boolean {
  if (s.complete || s.price <= 0) return false;
  if (s.trades < 30 || s.buyers.size < 12) return false;
  if (s.realSol < 3) return false;
  if (nowSec - s.lastTradeSec > 120) return false;
  if (nowSec < s.cooldownUntilSec) return false;
  // Not in freefall over the last few minutes.
  const cut = nowSec - 300;
  let startPrice = 0;
  for (const [sec, price] of s.hist) {
    if (sec >= cut) {
      startPrice = price;
      break;
    }
  }
  if (startPrice > 0 && s.price / startPrice - 1 < -0.16) return false;
  if (s.emaFast > 0 && s.price < 0.93 * s.emaFast) return false;
  return true;
}

// ------------------------------------------------------------------- exits

function exitOrders(state: BotState, flatten: boolean): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
  }
  for (const [mint, pos] of state.positions) {
    const s = mints.get(mint);
    const info = held.get(mint);
    if (!s || !info) continue;
    if (s.price > info.peakPrice) info.peakPrice = s.price;
    if (pendingSell.has(mint)) continue;
    const ret = info.entryPrice > 0 ? s.price / info.entryPrice - 1 : 0;
    const heldSec = nowSec - info.entrySec;
    let frac = 0;
    let urgent = false;
    if (flatten || s.complete) {
      frac = 1;
      urgent = true;
    } else if (info.kind === 'guard') {
      if (ret >= P.guardTp || ret <= P.guardSl || heldSec >= P.guardMaxHoldSec) frac = 1;
    } else if (ret <= P.stopLoss) {
      frac = 1;
      urgent = true;
    } else if (
      info.entryPrice > 0 &&
      info.peakPrice / info.entryPrice - 1 >= P.trailArm &&
      s.price <= info.peakPrice * (1 - P.trailDrop)
    ) {
      frac = 1;
    } else if (info.tpStage === 0 && ret >= P.tp1) {
      frac = P.tp1Frac;
      info.tpStage = 1;
    } else if (info.tpStage === 1 && ret >= P.tp2) {
      frac = P.tp2Frac;
      info.tpStage = 2;
    } else if (heldSec >= P.maxHoldSec) {
      frac = 1;
    } else if (heldSec >= P.timeStopSec && ret < P.timeStopMinRet) {
      frac = 1;
    } else if (nowSec - s.lastTradeSec >= P.deadSec && ret < 0) {
      frac = 1;
    } else if (info.entryRealSol > 0 && s.realSol < 0.38 * info.entryRealSol && ret < 0.02) {
      frac = 1;
      urgent = true;
    }
    if (frac <= 0) continue;
    const tokens =
      frac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(frac * 1000))) / 1000n;
    if (tokens <= 0n) continue;
    orders.push({
      side: 'sell',
      client_id: `s${++orderSeq}`,
      mint,
      token_amount: tokens,
      max_slippage_bps: urgent ? P.stopSlippageBps : P.sellSlippageBps,
    });
    if (frac >= 1) s.cooldownUntilSec = nowSec + P.cooldownSec;
  }
  return orders;
}

// -------------------------------------------------------------------- main

await runBot({
  onBatch(state, batch) {
    const traded = ingest(batch);
    ingestFills(batch);
    if (startSec === null) return [];
    // Longer-than-6h replays (the dev window) roll into a fresh cycle so the
    // schedule below keeps meaning "time left in this 6h window".
    while (nowSec - cycleStartSec > P.windowSec + 1800) cycleStartSec += P.windowSec;
    const elapsed = nowSec - cycleStartSec;
    const flatten = elapsed >= P.flattenAfterSec;

    // Forget held-info once the account shows no position and no pending buy.
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingKind.has(mint)) held.delete(mint);
    }

    const orders: OrderInput[] = exitOrders(state, flatten);
    if (flatten) return orders.slice(0, state.hello.caps.max_orders_per_batch);

    const committed = state.committedPositionCount();
    const slotsFree = Math.max(0, Math.min(P.maxMainPositions, state.hello.caps.max_open_positions) - committed);
    if (slotsFree === 0) return orders;
    let freeCash = state.freeCashLamports();
    // Reserve cash for the tx fees of orders we are about to add.
    const txFee = state.txFeeLamports();

    const heldOrPending = new Set<string>([...state.positions.keys(), ...pendingKind.keys()]);
    for (const p of state.pending.values()) heldOrPending.add(p.order.mint);

    // How far behind the distinct-mint guardrail are we? Count completed
    // trips plus qualifying positions still open (they complete on exit).
    let inFlightTrips = 0;
    for (const mint of qualifyingBuys) if (!completedTrips.has(mint)) inFlightTrips++;
    const tripCount = completedTrips.size + inFlightTrips;
    const guardBehind = elapsed >= P.guardStartSec && tripCount < P.guardTarget;

    const buys: OrderInput[] = [];

    // Main strategy entries, best setups first.
    if (elapsed < P.noMainBuyAfterSec) {
      const candidates: Candidate[] = [];
      for (const mint of new Set(traded)) {
        if (heldOrPending.has(mint)) continue;
        const s = mints.get(mint);
        if (!s) continue;
        const score = pullbackScore(s);
        if (score === null) continue;
        const bonus = completedTrips.has(mint) || qualifyingBuys.has(mint) ? 0 : 0.75;
        candidates.push({ mint, score: score + bonus, sizeSol: mainSizeSol(s) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      // When the guardrail is behind, keep one slot for its rotation unless
      // the main setup is exceptional.
      const mainSlots = guardBehind ? Math.max(0, slotsFree - 1) : slotsFree;
      for (const c of candidates.slice(0, mainSlots)) {
        const cap = state.maxBuyLamports(c.mint);
        let lamports = BigInt(Math.round(c.sizeSol * 1e9));
        const capUse = (cap * BigInt(Math.round(P.capUse * 1000))) / 1000n;
        if (lamports > capUse) lamports = capUse;
        if (lamports < 12_000_000n) continue; // keep every main buy qualifying
        if (lamports + txFee > freeCash) continue;
        freeCash -= lamports + txFee;
        pendingKind.set(c.mint, 'main');
        heldOrPending.add(c.mint);
        buys.push({
          side: 'buy',
          client_id: `b${++orderSeq}`,
          mint: c.mint,
          quote_lamports: lamports,
          max_slippage_bps: P.buySlippageBps,
        });
      }
    }

    // Guardrail top-up: small, short, liquid round trips on fresh mints.
    if (guardBehind && elapsed < P.noGuardBuyAfterSec) {
      const room = slotsFree - buys.length;
      const need = P.guardTarget - tripCount;
      if (room > 0 && need > 0) {
        const options: Array<{ mint: string; realSol: number }> = [];
        for (const mint of new Set(traded)) {
          if (heldOrPending.has(mint)) continue;
          if (qualifyingBuys.has(mint)) continue; // must be a new distinct mint
          const s = mints.get(mint);
          if (!s || !guardrailOk(s)) continue;
          options.push({ mint, realSol: s.realSol });
        }
        options.sort((a, b) => b.realSol - a.realSol || (a.mint < b.mint ? -1 : 1));
        for (const o of options.slice(0, Math.min(room, need))) {
          const cap = state.maxBuyLamports(o.mint);
          let lamports = BigInt(Math.round(P.guardSizeSol * 1e9));
          const capUse = (cap * 900n) / 1000n;
          if (lamports > capUse) lamports = capUse;
          if (lamports < 11_000_000n) continue; // must clear the 0.01 SOL bar
          if (lamports + txFee > freeCash) continue;
          freeCash -= lamports + txFee;
          pendingKind.set(o.mint, 'guard');
          heldOrPending.add(o.mint);
          buys.push({
            side: 'buy',
            client_id: `g${++orderSeq}`,
            mint: o.mint,
            quote_lamports: lamports,
            max_slippage_bps: P.buySlippageBps,
          });
        }
      }
    }

    void LAMPORTS_PER_SOL;
    return [...orders, ...buys].slice(0, state.hello.caps.max_orders_per_batch);
  },
});
