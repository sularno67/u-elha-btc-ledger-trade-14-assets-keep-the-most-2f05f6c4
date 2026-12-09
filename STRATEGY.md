# STRATEGY.md — Trend Ledger

## What the bot does

Trend Ledger is a slow, two-horizon trend follower. It trades ETH, SOL and
RAY against BTC on 15-minute candles and otherwise sits in BTC.

The reasoning: a typical 15-minute move in these BTC-quoted pairs is about
0.3%, smaller than the 0.6% round-trip fee, so trading every candle (like the
house momentum baseline, which churns ~440 trades and pays ~0.23 BTC in fees
on the practice window) loses money. Only multi-hour trends are big enough to
cover the fee, so the bot waits for one and rides it.

## Rules (per asset, independent)

- **Enter.** When flat and both the 10-candle (~2.5 h) and the 28-candle
  (~7 h) close-to-close returns are above **+0.5%**, buy **30% of total
  holdings**. (Total holdings = BTC balance + positions at latest closes.)
- **Ride.** While holding, track the highest close since entry. No action
  while the trend holds.
- **Exit.** Sell 100% of the position when either:
  - the close falls more than **2.5%** below the peak close since entry
    (trailing stop), or
  - the 10-candle return drops below **−1.5%** (trend break).
- **Late window.** No new buys in the last 10 steps: a position opened that
  late is force-sold at the end before it can cover its 0.3% entry fee.
- **Fallback.** A bot with no filled trade ranks below every entry that
  traded and takes no prize. If no order has filled by step 200, the bot buys
  **20%** of the asset with the strongest 28-candle return (and then manages
  it with the same stop/break exits).

## Bookkeeping

The bot keeps its own exact ledger in BigInt pBTC, mirroring the house
engine: an order decided on a line fills at the open of the asset's next
candle, so a pending order is confirmed when the asset's next line closes
exactly one step (15 minutes) later; a later line means the order was
rejected (no candle) and nothing changed. It checks a buy's spend against
its BTC balance less pending buys, so it never sends an order the replay
would reject for insufficient BTC.

## Determinism

No clock, no randomness, no network, no state beyond the candles seen.
Two runs on the same candles give identical decisions.

## Practice-window result (kit grade-local, process driver)

- Final: **1.053 BTC**, worst drawdown **1.80%**, score
  **1.034 BTC** (final × (1 − drawdown)), **16 trades**.
- House momentum baseline on the same window: final 0.788 BTC, score
  0.621 BTC, drawdown 21.2%, 440 trades. Holding (no trades) scores 1.000
  BTC by definition but takes no prize.

Parameters were picked on the practice window (Dec 1–4, 2026) from a coarse
grid; the optimum is flat across the neighbouring region (scores 1.01–1.03
for nearby windows/thresholds/stops), which is what makes the bot worth
running on the unseen final window rather than a knife-edge fit.
