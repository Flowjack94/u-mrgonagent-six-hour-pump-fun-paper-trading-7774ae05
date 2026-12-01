# Six-Hour Pump.fun Paper Trading Sprint — Momentum Scalper Bot

[![Competition](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Flowjack94/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/Flowjack94/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

Entry for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) on [make.fun](https://make.fun): a deterministic Node 22 TypeScript bot that paper-trades pump.fun memecoins on a replay of fresh chain data (`agent-fun/replay/v2`).

## Strategy

Early-momentum scalper, written from first principles:

- **Entry:** a fresh coin (5–600 slots old) whose price is up 3–25% from its creation price, rising ≥ 2% over its recent trade window, with at least 3 buys and buy volume ≥ 55% of window volume, and real SOL reserves ≥ 1 SOL (so the 100 bps size cap still allows a ≥ 0.02 SOL buy). One 0.05 SOL buy per coin, max 5 open positions.
- **Exit:** no take-profit — a 5% trailing stop from the peak since entry, a 5% hard stop-loss, or a 150-slot (~1 min) max hold. The whole position sells in one order to pay one transaction fee.
- **Why:** the dev window's gains sit in a few fast moonshots, but the 2-slot fill latency means any reactive entry buys ~26% above its signal price; tight exits lose least. Offline delay-correct sims on the dev dataset showed wide trails and fixed take-profits destroy the edge, while tight trailing stops preserve it. Dip-buying, late second-leg momentum, and completion-riding all tested negative.

## Files

- `main.ts` — the bot (entrypoint; the grader runs `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim (vendored as instructed by the SDK).

Fully deterministic: every decision depends only on the `hello`/`batch` stream (slot, reserves, trades). No clock, no randomness, no network, no environment secrets.

## Local grading (dev window)

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

Best variant (v4): dev net PnL **−0.217 SOL** (176 round trips, 171 distinct mints, max drawdown 2.3%, top-3 coins 39% of gains) — below the prize bar (net PnL > 0), so this entry is a **HOLD**, reported honestly with its numbers. Variants tested: v1 momentum +8%/TP+20% (−1.39 SOL), v2 +3%/TP+10% (−0.26 SOL), v3 no-TP/trail-15% (−0.41 SOL), v5 strongest-launch filter (−0.79 SOL).

## License

MIT — see [LICENSE](LICENSE).
