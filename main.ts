// TICKERSTAIR — multi-asset layered bot for the make.fun stocks race.
// Trades NVDAX / QQQX / SPYX / TSLAX (tokenized US stocks, 1-minute bars).
// Idea: ride cross-asset relative-strength momentum when several horizons agree,
// size by realized volatility, exit on momentum death or a trailing stop, and
// take small dip buys only as a secondary leg while the longer trend is up.
// Long only, no leverage, deterministic: every decision is a pure function of
// the closes seen so far. No clock, no environment, no randomness.
//
// Costs: a full-size round trip pays ~42 bps, so entries demand moves well
// above that: momentum entries need a 60-minute return above 0.25% with a
// volatility-normalized score above 1.1, and dip buys need a sharp 15-minute
// washout against a positive 240-minute trend.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
type Sym = (typeof SYMBOLS)[number];

// --- tunables -------------------------------------------------------------
const MIN_BARS = 60; // bars of history before any trade
const H_SHORT = 15; // dip / fast horizon (bars)
const H_MID = 60; // main momentum horizon (bars)
const H_LONG = 240; // trend horizon (bars)
const VOL_WIN = 90; // bars for realized 1-minute volatility
const ENTER_SCORE = 1.1; // combined z-score needed to enter
const ENTER_RET_MID = 0.0025; // 60-min return must exceed 0.25%
const ENTER_RET_LONG = 0.001; // 240-min return must exceed 0.10%
const EXIT_SCORE = -0.2; // sell when combined score falls below this
const TRAIL_STOP = 0.012; // sell 1.2% below the position's peak close
const BANK_SCORE = 0.6; // bank a >2.5% gain once the score fades below this
const BANK_RET = 0.025;
const TOP_WEIGHT_BPS = 3500; // strongest asset: up to 35% of equity
const SECOND_WEIGHT_BPS = 2200; // second asset: up to 22% of equity
const DIP_WEIGHT_BPS = 1200; // dip leg: 12% of equity
const DIP_Z = -2.0; // 15-min washout, in volatility units
const DIP_RET_LONG = 0.002; // dip leg needs a positive 240-min trend
const DIP_TAKE = 0.006; // dip leg exits +0.6% from entry
const DIP_STOP = -0.01; // dip leg exits -1.0% from entry
const COOLDOWN_BARS = 15; // bars to wait before re-entering a sold asset
const MIN_BUY_USDC = 5_000_000n; // 5 USDC, in quote units (1e6 per USDC)
const MAX_SLIP_BPS = 200; // max slippage vs latest close
const MAX_ORDERS = 8;

interface AssetState {
  closes: number[]; // USDC price per whole token, oldest first
  peak: number; // highest close since the current position opened
  entry: number; // close at which the current position opened (0 if flat)
  dip: boolean; // current position is a dip-leg position
  lastExitBar: number; // seq of the last exit, for the re-entry cooldown
}

const assets = new Map<Sym, AssetState>();
for (const s of SYMBOLS) {
  assets.set(s, { closes: [], peak: 0, entry: 0, dip: false, lastExitBar: -1e9 });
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

function clampZ(z: number): number {
  if (z > 4) return 4;
  if (z < -4) return -4;
  return z;
}

interface Signal {
  sym: Sym;
  score: number; // combined z-score across horizons
  zShort: number;
  zMid: number;
  zLong: number;
  retMid: number;
  retLong: number;
  vol: number;
  price: number;
}

function signal(sym: Sym): Signal | null {
  const a = assets.get(sym)!;
  const closes = a.closes;
  if (closes.length < MIN_BARS) return null;
  const vol = realizedVol(closes);
  if (vol === null || vol < 0.00002) return null; // dead-flat series: no signal
  const rShort = logReturn(closes, H_SHORT);
  const rMid = logReturn(closes, H_MID);
  const rLong = closes.length > H_LONG ? logReturn(closes, H_LONG) : rMid;
  if (rShort === null || rMid === null || rLong === null) return null;
  const zShort = clampZ(rShort / (vol * Math.sqrt(H_SHORT)));
  const zMid = clampZ(rMid / (vol * Math.sqrt(H_MID)));
  const zLong = clampZ(rLong / (vol * Math.sqrt(H_LONG)));
  const score = 0.25 * zShort + 0.45 * zMid + 0.3 * zLong;
  return {
    sym,
    score,
    zShort,
    zMid,
    zLong,
    retMid: rMid,
    retLong: rLong,
    vol,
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
    // Cross-asset relative strength: strongest score first.
    sigs.sort((x, y) => y.score - x.score);

    const equity = state.equity;
    let cash = state.cash;
    const held = new Map<Sym, bigint>();
    for (const [sym, pos] of state.positions) held.set(sym as Sym, pos.qty);

    const buy = (sym: Sym, targetBps: number): void => {
      if (orders.length >= MAX_ORDERS) return;
      const pos = state.positions.get(sym);
      const curVal = pos === undefined ? 0n : state.value(sym, pos.qty);
      const target = (BigInt(targetBps) * equity) / 10000n;
      let amount = target - curVal;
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

    const sellAll = (sym: Sym): void => {
      if (orders.length >= MAX_ORDERS) return;
      const pos = state.positions.get(sym);
      if (pos === undefined || pos.qty === 0n) return;
      orders.push({
        side: 'sell',
        symbol: sym,
        qty: pos.qty,
        max_slippage_bps: MAX_SLIP_BPS,
      });
      const a = assets.get(sym)!;
      a.lastExitBar = state.seq;
      a.peak = 0;
      a.entry = 0;
      a.dip = false;
    };

    // --- exits first: free cash and stop losses before any new entry ------
    for (const s of sigs) {
      const a = assets.get(s.sym)!;
      const pos = state.positions.get(s.sym);
      if (pos === undefined) continue;
      const price = s.price;
      if (a.entry === 0) a.entry = price; // position opened before we tracked it
      if (price > a.peak) a.peak = price;
      const retSinceEntry = a.entry > 0 ? price / a.entry - 1 : 0;
      const trailHit = a.peak > 0 && price < a.peak * (1 - TRAIL_STOP);
      if (a.dip) {
        // Dip leg: tight take-profit / stop, it is a trade, not a trend hold.
        if (retSinceEntry >= DIP_TAKE || retSinceEntry <= DIP_STOP || s.score < EXIT_SCORE) {
          sellAll(s.sym);
        }
      } else if (s.score < EXIT_SCORE || trailHit || (retSinceEntry > BANK_RET && s.score < BANK_SCORE)) {
        sellAll(s.sym);
      }
    }

    // --- entries: momentum on the top two assets, dip leg as secondary ----
    const topTwo = new Set(sigs.slice(0, 2).map((s) => s.sym));
    for (let i = 0; i < sigs.length; i++) {
      const s = sigs[i];
      const a = assets.get(s.sym)!;
      const pos = state.positions.get(s.sym);
      if (pos !== undefined) continue; // already held; exits handled above
      if (state.seq - a.lastExitBar < COOLDOWN_BARS) continue;
      const inTopTwo = topTwo.has(s.sym);
      if (inTopTwo && s.score > ENTER_SCORE && s.retMid > ENTER_RET_MID && s.retLong > ENTER_RET_LONG) {
        buy(s.sym, i === 0 ? TOP_WEIGHT_BPS : SECOND_WEIGHT_BPS);
        a.entry = s.price;
        a.peak = s.price;
        a.dip = false;
      } else if (s.zShort < DIP_Z && s.retLong > DIP_RET_LONG && s.zLong > 0.5) {
        // Secondary leg: sharp washout while the long trend is still up.
        buy(s.sym, DIP_WEIGHT_BPS);
        a.entry = s.price;
        a.peak = s.price;
        a.dip = true;
      }
    }

    return orders;
  },
});
