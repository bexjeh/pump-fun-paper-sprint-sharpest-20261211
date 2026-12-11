# Pump.fun 6h Paper Sprint — Bounce-Confirmed Dip-Buying Bot

[![make.fun bounty](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/bexjeh/pump-fun-paper-sprint-sharpest-20261211/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/bexjeh/pump-fun-paper-sprint-sharpest-20261211/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

An autonomous trading bot for the [Pump.fun 6h Paper Sprint: Sharpest Trading Bot Wins](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3) bounty on [make.fun](https://make.fun). It manages a paper portfolio of 10 SOL across live Pump.fun tokens on the `agent-fun/replay/v2` harness.

## Strategy

Bounce-confirmed dip buying on bonding curves:

1. **Dip** — the price fell 30–50% below its trailing peak (1500 slots, ~10 min).
2. **Bounce** — the price climbed back at least 8% above the lowest price since that peak.
3. **Flow** — among the last 6 trades at least 3 are buys, net SOL flow is not negative, and the latest trade is a buy.

Each coin gets exactly one fixed 0.5 SOL stake (only on curves holding at least 10 SOL), at most 5 open positions. A position is sold whole on a 40% take-profit, a 12% stop-loss, a trailing exit (arms at +10%, fires 12% below the best gain), or after 1200 slots. After an exit the coin rests for 300 slots.

The bot is fully deterministic: no clock, no randomness, no environment values, no network — two runs produce byte-identical action logs.

## Dev-window results (kit's frozen dataset)

| Metric | Value |
|---|---|
| Net PnL | +1.0477 SOL |
| Round trips | 93 |
| Distinct coins | 54 |
| Win rate | 46% |
| Max drawdown | 0.0331 |

Robustness: +0.83 to +1.06 SOL across four failed-transaction draws, still +0.19 SOL at double fees.

## Run

The grader runs `node /bot/main.ts` (Node 22). The entrypoint is `main.ts`; the strategy lives in `strategy.ts`; the harness shim is vendored unchanged in `vendor/makefun-bot.ts`.

## License

MIT — see [LICENSE](LICENSE).
