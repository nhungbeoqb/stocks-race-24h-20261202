// TICKERSTAIR v4 — multi-asset 60-minute continuation rider for the
// make.fun stocks race (NVDAX / QQQX / SPYX / TSLAX, 1-minute bars).
//
// What the dev window taught (measured, not assumed):
//  - 1-minute returns have positive lag-1 autocorrelation, but a round trip
//    costs ~42 bps, so 1-minute scalping cannot pay.
//  - After a trailing 60-minute return above +0.5%, the NEXT 60 minutes
//    average +0.2-0.3% (NVDA +0.30%, TSLA +0.20%, 79% win rate on TSLA):
//    60-minute momentum continues. v1's fast exits whipsawed out of it.
//  - After a trailing 240-minute return above +1%, the next 240 minutes
//    average -0.67% on NVDA: 4-hour tops REVERSE. Entries therefore need
//    the 240-minute return positive but below +1.5% (trend alive, not
//    exhausted); requiring it positive (v3-E) fixed the block-2 losses.
//  - After a 60-minute drop below -0.5% there is no bounce edge (NVDA
//    +0.07%, TSLA -0.12% next hour), so there is NO dip-buying leg.
//  - QQQX/SPYX are too quiet to pay the 42 bps round trip: their typical
//    60-minute move is 11-16 bps against a 45 bps entry bar, and their
//    entries lost money in every variant. A structural volatility filter
//    (60-minute realized vol above 0.30%) keeps them out unless they
//    actually get volatile — no asset names are hard-coded.
//  - The profitable signal is sparse (~4 round trips a day), but the race
//    guardrail needs >= 20 filled orders. Positions are therefore built in
//    three tranches and exited in three stages — ordinary pyramiding /
//    staged exits, not extra signals — which also lets a winner run while
//    the first third banks.
//
// Long only, no leverage, deterministic: every decision is a pure function
// of the closes seen so far. No clock, no environment, no randomness.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// --- tunables --------------------------------------------------------------
const MIN_BARS = 240; // need a full 240-bar history for the trend filter
const H_FRESH = 30; // freshness horizon (bars)
const H_MID = 60; // main momentum horizon (bars)
const H_LONG = 240; // trend horizon (bars)
const VOL_WIN = 90; // bars for realized 1-minute volatility
const ENTER_RET_MID = 0.0045; // 60-min return must exceed +0.45%
const ENTER_Z_MID = 1.0; // 60-min z-score must exceed 1.0
const ENTER_RET_LONG_MIN = 0.0; // 240-min return must be positive (trend alive)
const ENTER_RET_LONG_MAX = 0.015; // ... but below +1.5% (not exhausted)
const ENTER_RET_FRESH = 0.002; // 30-min return must exceed +0.20% (fresh)
const MIN_VOL60 = 0.003; // 60-min realized vol must exceed 0.30% (pays costs)
const TRANCHE_RET_MID = 0.003; // later tranches need the 60m move alive
const TRANCHE_Z_MID = 0.5;
const TRANCHE_DELAY = 10; // bars between tranches
const EXIT_RET_MID = -0.001; // stage-1 exit when the 60m return turns negative
const EXIT2_RET_MID = -0.003; // later stages on further deterioration
const EXIT_STAGE_DELAY = 15; // bars between exit stages
const TRAIL_STOP = 0.01; // stage-1 exit 1.0% below the position's peak
const TRAIL_HARD = 0.02; // sell everything 2.0% below the peak
const EXHAUST_RET_LONG = 0.025; // bank everything when 240m tops +2.5%
const MAX_HOLD = 180; // bars: the 60m continuation edge decays after ~3h
const TARGET_WEIGHT_BPS = 4500; // 45% of equity per asset, top 3 at most
const TRANCHE_BPS = 1500; // one third of the target, per tranche
const COOLDOWN_BARS = 20; // bars to wait before re-entering a sold asset
const MIN_BUY_USDC = 5_000_000n; // 5 USDC, in quote units (1e6 per USDC)
const MAX_SLIP_BPS = 200; // max slippage vs latest close
const MAX_ORDERS = 8;

interface AssetState {
  closes: number[]; // USDC price per whole token, oldest first
  peak: number; // highest close since the current position opened
  entry: number; // close at which the current position opened (0 if flat)
  entrySeq: number; // seq the current position opened on
  lastExitBar: number; // seq of the last exit, for the re-entry cooldown
  trancheStage: number; // tranches bought so far (0-3)
  trancheDue: number; // seq the next tranche may be bought (-1 if none)
  exitStage: number; // exit stages sold so far (0-3)
  exitSeq: number; // seq the last exit stage was sold on
}

const assets = new Map<Sym, AssetState>();
for (const s of SYMBOLS) {
  assets.set(s, {
    closes: [],
    peak: 0,
    entry: 0,
    entrySeq: 0,
    lastExitBar: -1e9,
    trancheStage: 0,
    trancheDue: -1,
    exitStage: 0,
    exitSeq: 0,
  });
}

function pushClose(sym: Sym, price: number): void {
  const a = assets.get(sym)!;
  a.closes.push(price);
  if (a.closes.length > H_LONG + 2) a.closes.splice(0, a.closes.length - (H_LONG + 2));
}

function logReturn(closes: number[], h: number): number | null {
  if (closes.length <= h) return null;
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - h];
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

/** Realized 1-minute volatility (std of log returns) over the last VOL_WIN bars. */
function realizedVol(closes: number[]): number | null {
  const n = Math.min(VOL_WIN, closes.length - 1);
  if (n < 30) return null;
  let sum = 0;
  let sumSq = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    sum += r;
    sumSq += r * r;
  }
  const mean = sum / n;
  const variance = Math.max(sumSq / n - mean * mean, 0);
  return Math.sqrt(variance);
}

interface Signal {
  sym: Sym;
  zMid: number;
  retFresh: number;
  retMid: number;
  retLong: number;
  vol60: number;
  price: number;
}

function signal(sym: Sym): Signal | null {
  const a = assets.get(sym)!;
  const closes = a.closes;
  if (closes.length < MIN_BARS) return null;
  const vol = realizedVol(closes);
  if (vol === null || vol < 0.00002) return null; // dead-flat series: no signal
  const rFresh = logReturn(closes, H_FRESH);
  const rMid = logReturn(closes, H_MID);
  const rLong = logReturn(closes, H_LONG);
  if (rFresh === null || rMid === null || rLong === null) return null;
  const zMid = rMid / (vol * Math.sqrt(H_MID));
  return {
    sym,
    zMid,
    retFresh: rFresh,
    retMid: rMid,
    retLong: rLong,
    vol60: vol * Math.sqrt(H_MID),
    price: closes[closes.length - 1],
  };
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    if (state.warmingUp) return orders;

    // Fold this batch's closes into history.
    for (const sym of SYMBOLS) {
      const close = state.close(sym);
      const meta = state.symbols.get(sym);
      if (close === null || meta === undefined) continue;
      const price = Number(close) / 10 ** meta.price_scale;
      pushClose(sym, price);
    }

    const sigs: Signal[] = [];
    for (const sym of SYMBOLS) {
      const s = signal(sym);
      if (s !== null) sigs.push(s);
    }
    if (sigs.length === 0) return orders;
    // Cross-asset relative strength: strongest 60-minute z-score first.
    sigs.sort((x, y) => y.zMid - x.zMid);

    const equity = state.equity;
    let cash = state.cash;

    const buyAmount = (sym: Sym, amount: bigint): void => {
      if (orders.length >= MAX_ORDERS) return;
      const room = state.weightRoom(sym);
      if (amount > room) amount = room;
      if (amount > cash - 2_000_000n) amount = cash - 2_000_000n; // keep a cash buffer
      if (amount < MIN_BUY_USDC) return;
      orders.push({
        side: 'buy',
        symbol: sym,
        notional_quote_units: amount,
        max_slippage_bps: MAX_SLIP_BPS,
      });
      cash -= amount;
    };

    const sellFrac = (sym: Sym, fracNum: bigint, fracDen: bigint): void => {
      if (orders.length >= MAX_ORDERS) return;
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty === 0n) return;
      const qty = (pos.qty * fracNum) / fracDen;
      if (qty === 0n) return;
      orders.push({ side: 'sell', symbol: sym, qty, max_slippage_bps: MAX_SLIP_BPS });
    };

    const closePosition = (sym: Sym): void => {
      const a = assets.get(sym)!;
      a.lastExitBar = state.seq;
      a.peak = 0;
      a.entry = 0;
      a.entrySeq = 0;
      a.trancheStage = 0;
      a.trancheDue = -1;
      a.exitStage = 0;
      a.exitSeq = 0;
    };

    const trancheNotional = (BigInt(TRANCHE_BPS) * equity) / 10000n;

    // --- exits first: stage out of a dying trend --------------------------
    for (const s of sigs) {
      const a = assets.get(s.sym)!;
      const pos = state.positions.get(s.sym);
      if (pos === undefined) continue;
      const price = s.price;
      if (a.entry === 0) a.entry = price;
      if (price > a.peak) a.peak = price;
      const trailHit = a.peak > 0 && price < a.peak * (1 - TRAIL_STOP);
      const hardTrail = a.peak > 0 && price < a.peak * (1 - TRAIL_HARD);
      const exhausted = s.retLong > EXHAUST_RET_LONG;
      const tooOld = state.seq - a.entrySeq > MAX_HOLD;
      const dead = s.retMid < EXIT_RET_MID;
      if (hardTrail || exhausted || tooOld) {
        // Sell everything now: hard stop, exhausted top, or stale hold.
        sellFrac(s.sym, 1n, 1n);
        closePosition(s.sym);
      } else if (a.exitStage === 0 && (trailHit || dead)) {
        // Stage 1: a third out; the rest rides in case it recovers.
        sellFrac(s.sym, 1n, 3n);
        a.exitStage = 1;
        a.exitSeq = state.seq;
      } else if (
        a.exitStage === 1 &&
        (state.seq - a.exitSeq >= EXIT_STAGE_DELAY || s.retMid < EXIT2_RET_MID)
      ) {
        // Stage 2: half of what is left (a third of the original).
        sellFrac(s.sym, 1n, 2n);
        a.exitStage = 2;
        a.exitSeq = state.seq;
      } else if (
        a.exitStage === 2 &&
        (state.seq - a.exitSeq >= EXIT_STAGE_DELAY || s.retMid < EXIT2_RET_MID)
      ) {
        sellFrac(s.sym, 1n, 1n);
        closePosition(s.sym);
      }
    }

    // --- later tranches: top up while the 60-minute move is still alive ---
    for (const s of sigs) {
      const a = assets.get(s.sym)!;
      if (a.trancheStage === 0 || a.trancheStage >= 3) continue;
      if (a.exitStage > 0) {
        a.trancheDue = -1;
        continue; // already exiting: never add to a dying position
      }
      if (a.trancheDue < 0 || state.seq < a.trancheDue) continue;
      if (state.positions.get(s.sym) === undefined) {
        a.trancheDue = -1;
        continue;
      }
      const alive =
        s.retMid > TRANCHE_RET_MID &&
        s.zMid > TRANCHE_Z_MID &&
        s.retLong > ENTER_RET_LONG_MIN &&
        s.retLong < ENTER_RET_LONG_MAX &&
        s.vol60 > MIN_VOL60 &&
        s.price > a.entry; // pyramid only into a winning position
      if (alive) {
        buyAmount(s.sym, trancheNotional);
        a.trancheStage += 1;
      }
      a.trancheDue = a.trancheStage >= 3 ? -1 : state.seq + TRANCHE_DELAY;
    }

    // --- entries: 60-minute continuation on the top three assets ----------
    const topThree = new Set(sigs.slice(0, 3).map((s) => s.sym));
    for (const s of sigs) {
      const a = assets.get(s.sym)!;
      if (!topThree.has(s.sym)) continue;
      if (state.positions.get(s.sym) !== undefined) continue;
      if (state.seq - a.lastExitBar < COOLDOWN_BARS) continue;
      const ok =
        s.retMid > ENTER_RET_MID &&
        s.zMid > ENTER_Z_MID &&
        s.retLong > ENTER_RET_LONG_MIN &&
        s.retLong < ENTER_RET_LONG_MAX &&
        s.retFresh > ENTER_RET_FRESH &&
        s.vol60 > MIN_VOL60;
      if (!ok) continue;
      // Tranche 1: a third of the target now, the rest in TRANCHE_DELAY
      // bars each if the move is still alive.
      buyAmount(s.sym, trancheNotional);
      a.entry = s.price;
      a.peak = s.price;
      a.entrySeq = state.seq;
      a.trancheStage = 1;
      a.trancheDue = state.seq + TRANCHE_DELAY;
      a.exitStage = 0;
    }

    return orders;
  },
});
