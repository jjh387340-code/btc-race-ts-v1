# BTC scalp-race bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/jjh387340-code/btc-race-ts-v1/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/jjh387340-code/btc-race-ts-v1/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A bot for make.fun's **"BTC scalp race on 1-minute bars"**
(`btc-race-4h-20261201-1000`): it trades Coinbase Wrapped BTC (cbBTC)
against USDC on 1-minute bars, starting from 1,000 USDC of paper money,
long only. Run with `node main.ts` (Node 22, TypeScript via type stripping,
standard library only).

## Strategy

The dev window (1,440 1-minute bars) is close to a random walk with a small
upward drift (+290 bps over 24 h), and a full-size round trip costs ~26-38
bps in fee (4 bps), slippage (2 bps) and pool impact. Every short-horizon
timing rule we tested — 5-bar momentum, EMA(8)/EMA(21) crosses, 20-60 bar
trend following — lost money after costs (the house `ema-cross` baseline
loses $74 on the dev window). So the bot is built the other way round:

1. **Core (drift capture).** Buy everything on the first bar and stay long.
   This is what makes money: buy-and-hold alone scores +$25.32 on the dev
   window. The core never times the market.
2. **Fade trims (trade generation).** When the price runs up 70 bps in
   5 bars, sell a $105 slice of the core; buy it back when the price pulls
   back 16 bps or after 5 bars. Sharp 5-bar runs fade a little over the
   next few bars, so each round trip is nearly free — and it manufactures
   the trades the race requires (at least 20 on the 4-hour window).
3. **Dip buys.** When the price drops 50 bps in 5 bars, spend $105 of free
   cash (freed by trim sells) on the dip; sell it back once the price
   recovers 20 bps, or after 30 bars. Sharp 5-bar drops bounce a little.
4. **Idle fallback.** If no trade has happened for 15 bars, force a trim
   sell anyway, so the bot still clears 20 trades on a quiet race window
   (a completely flat 240-bar window still yields 28 trades).
5. **Crash stop.** If equity falls 10% below its peak, sell everything and
   stand aside; re-enter once the price recovers 100 bps above the
   stop-out close. This only guards the 25% maximum-drawdown limit — it
   never fired on the dev window (max drawdown there was 3.5%).

All decisions are exact integer functions of the bars seen so far and the
account the harness reports. No wall clock, no randomness, no environment,
no network — two runs on the same bars produce byte-identical orders.
Orders are reconciled against the fills each batch reports, so a rejected
order never corrupts the bot's books.

## Dev-window results (kit `grade-local`, process driver)

| Metric | Value |
|---|---|
| Net P&L | **+13.27 USDC (+1.33%)** |
| Trades | 156 |
| Max drawdown | 3.49% |
| Win rate | 1.000 |
| Fees | $7.91 |
| Sharpe (per bar) | 0.013 |
| Exposure | 0.954 |

One order was rejected in the grade, and only one: a buyback sent on the
very last bar, refused `after_end` because there is no bar after it to fill
on. It costs nothing and changes nothing.

For comparison on the same window: buy-and-hold +$25.32 (1 trade, fails the
20-trade guardrail), house `ema-cross` −$74.32 (56 trades), house
`momentum` +$19.38 (1 trade). This bot trades the 20-trade guardrail for
about $12 of the buy-and-hold profit and keeps the drawdown at 3.5%.

Robustness checks (a Python replica of the same logic, plus direct
edge-case runs of this TypeScript bot through a synthetic harness): on each
240-bar block of the dev window the bot makes 26-32 trades; on a flat
market it makes 28 trades at −$6.04; on a steady −30% crash it stops out
at −10.3% drawdown; on a V-shaped −12%/+18% move it re-enters and finishes
+$100.33. The TypeScript bot itself was also run against synthetic
empty / single-bar / flat / gap / warmup / crash / spike / V-shape
windows: it exits cleanly, answers every batch, and never sends an invalid
order.

## Files

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts` protocol shim.
- `README.md`, `LICENSE` (MIT).

## Parameters

In `main.ts`: `SELL_R5_BPS = 70`, `BUYBACK_BPS = 16`,
`BUYBACK_MAX_BARS = 5`, `MAX_TRIMS = 2`, `DIP_R5_BPS = -50`,
`DIP_TP_BPS = 20`, `DIP_MAX_HOLD = 30`, `MAX_DIPS = 1`,
`TRIM_USDC = $105`, `FALLBACK_BARS = 15`, `MAX_SLIPPAGE_BPS = 300`,
crash stop at 10% below peak equity, re-entry 100 bps above the stop-out
close. Chosen by grid search on the frozen dev window and checked on each
of its six 240-bar blocks for trade count and drawdown.
