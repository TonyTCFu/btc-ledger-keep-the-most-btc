# Strategy: slow EMA trend-following with a drawdown guard

## The goal, in one line

Keep the most BTC: buy an asset only when it is in a clear, slow uptrend
against BTC, exit when that trend turns, and never let one bad move cost
more than a few percent of total holdings. Score = final BTC × (1 − worst
drawdown), so a shallow drawdown is worth as much as a gain.

## How the bot decides

The bot reads one 15-minute candle per line (ETH, SOL, RAY, each quoted in
BTC) and answers each line before the next arrives. All prices are integers
(BigInt, pBTC); there is no randomness, no clock, no network, so two runs on
the same candles give byte-identical decisions.

1. **Warm-up.** No buys until it has seen 144 closes (36 hours) of an asset,
   so the slow EMA is well formed before it trusts it.
2. **Trend.** It keeps a fast EMA (24 candles = 6h) and a slow EMA (144
   candles = 36h) of each asset's close. Fast above slow means uptrend.
   When the trend is up and it holds none of the asset, it buys 33% of total
   holdings (less if the BTC balance cannot cover 33%, never under the 20%
   minimum the rules require).
3. **Exit.** It sells 100% when the fast EMA falls back under the slow EMA.
   One position per asset at a time; after a sell it waits 4 candles before
   re-buying the same asset, so one whipsaw does not cost two fees.
4. **Drawdown guard.** It tracks total holdings against their running peak.
   If holdings fall 4% under the peak, it sells 100% of every held asset
   and waits 8 candles before buying again.
5. **Its own ledger.** The bot mirrors the replay's arithmetic in its head:
   BTC balance, positions, pending orders, fills at the next candle's open,
   0.3% fee on every trade. That is how it always knows its true total
   holdings E and never asks for a buy it cannot afford. An order decided on
   an asset's line fills at that asset's next candle open; if the next line
   comes later than one step, the order was rejected and nothing changed.

## What it does not do

- No trailing stop per asset. Backtests showed dips recover and stops just
  pay fees (a 2% trailing stop cut the practice score from 1.033 to 0.976).
- No fast exit (selling when the close falls under the fast EMA). Prices
  cross the fast EMA constantly in chop; that variant made 70+ trades and
  the score fell to 0.88 on the practice window.
- No leverage, no shorting, no martingale: at most 33% of holdings per
  asset, at most three positions, the rest stays in BTC.
- It never trades on the last step (an order there cannot fill), and it
  never needs more than a few hundred milliseconds for the whole window.

## Backtest (practice window, 2026-12-01–04, 288 steps)

Local simulator replicating the kit's ledger exactly (kit's own
`ledger.ts`, same fills, fees, close-out and score):

| | Score (BTC) | Final BTC | Worst drawdown | Trades |
|---|---|---|---|---|
| This bot | **1.0429** | 1.0638 | 1.96% | 7 (5 buys, 2 sells) |
| Hold BTC (no trades) | 1.0000 | 1.0000 | 0% | 0 (ranks below all traders) |
| House momentum baseline | 0.6209 | 0.7880 | 21.20% | 440 |

On a stress test that mirrors the practice window into a down market
(same volatility, all three assets falling ~9% instead of rising), the bot
scores 0.9516 with 6 trades — it loses about 5% where buy-and-hold would
lose ~9% and the momentum baseline scores 0.557. Full tuning log:
TUNING.md.
