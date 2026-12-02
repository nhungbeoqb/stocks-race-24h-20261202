# TICKERSTAIR

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/nhungbeoqb/stocks-race-24h-20261202/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/nhungbeoqb/stocks-race-24h-20261202/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)

A trading bot for the make.fun bounty **"Race a tokenized stock trading bot live for 24 hours"**
(`stocks-race-24h-20261202-0400`). It trades NVDAX / QQQX / SPYX / TSLAX — tokenized US
stocks and ETFs on Solana — minute by minute, long only, starting from 1,000 USDC.

## Strategy

A 60-minute continuation rider, built from what the dev window actually shows:

- **60-minute momentum continues.** After a trailing 60-minute return above +0.5%, the
  next 60 minutes average +0.2–0.3% (NVDA +0.30%, TSLA +0.20%). Entries require a
  strong, fresh 60-minute move: return > +0.45%, z-score > 1.0, 30-minute return > +0.20%.
- **240-minute tops reverse.** After a trailing 240-minute return above +1%, the next
  240 minutes average −0.67% on NVDA. Entries therefore need the 240-minute return
  positive but below +1.5% — trend alive, not exhausted — and positions are banked
  in full when it tops +2.5%.
- **No dip buying.** After a 60-minute drop below −0.5% there is no bounce edge
  (NVDA +0.07%, TSLA −0.12% next hour), and a round trip costs ~42 bps. There is no
  mean-reversion leg.
- **Volatility filter.** An asset trades only when its 60-minute realized volatility
  exceeds 0.30% — below that, its typical hourly move cannot pay the round-trip cost.
  (QQQX/SPYX usually sit below it; NVDAX/TSLAX usually sit above.)
- **Pyramiding, not churn.** Positions are built in three tranches of 15% of equity
  (45% target) and exited in three stages. Later tranches buy only into a winning
  position; exits stage out on a 1% trailing stop, a dead 60-minute return, a 2%
  hard stop, exhaustion, or a 3-hour max hold.

Everything is deterministic: every decision is a pure function of the closes seen
so far. No clock, no environment, no randomness.

## Dev-window result (grade-local, official kit)

| Metric | Value |
| --- | --- |
| Net PnL | **+8.73 USDC** |
| Trades | 20 (win rate 50%) |
| Max drawdown | 0.47% |
| Per-6h-block PnL | +1.19 / +7.48 / +0.06 / 0.00 |
| Buy-and-hold baseline | +1.96 USDC |
| Fees | 3.03 USDC (at 2× fees: +5.69 USDC) |
| Determinism | L1 regrade reproduced byte for byte |

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repo> --driver process
```

The entrypoint is `main.ts` (Node 22, erasable TypeScript only). The protocol shim
is vendored byte-for-byte from the kit SDK under `vendor/makefun-bars.ts`.

## License

MIT — see [LICENSE](LICENSE).
