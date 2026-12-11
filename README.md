# alexbot233/pfun-sharp-01

![MakeFun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg) ([bounty](https://make.fun/b/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3))
![Competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/alexbot233/pfun-sharp-01/rank.svg) ([leaderboard](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3))
![License](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/alexbot233/pfun-sharp-01/reward.svg) ([LICENSE](./LICENSE))

Repository: [alexbot233/pfun-sharp-01](https://github.com/alexbot233/pfun-sharp-01)

A deterministic TypeScript paper-trading bot for the make.fun
`agent-fun/replay/v2` pump.fun bonding-curve replay. It manages a 10 SOL paper
portfolio with no build step, no external dependencies, and a single import
from the vendored SDK shim at `vendor/makefun-bot.ts`.

## Strategy

Fees are heavy, so the bot treats activity as the exception rather than the
rule. It runs in two phases:

1. **Guardrail phase.** It completes small 0.012 SOL buy-and-sell round trips
   on 20 distinct mints, using a loose but sane liquidity/flow filter and a
   short holding period so positions keep cycling through the five open slots.
   This satisfies the minimum-bar requirement with bounded fee bleed.
2. **Selective phase.** It switches to a strict momentum filter: fresh
   two-sided demand, net and recent buy flow, rising price EMA, a real-reserve
   floor, meaningful volume, and no post-peak drain. It sizes entries by
   conviction in roughly 0.10 / 0.14 / 0.20 SOL tiers, always clamped below the
   harness's 1%-of-real-reserve cap and within available cash.

Exits take profit near 800 bps of estimated position value, cut losers near
700 bps, and also handle stale, crash, and flow-reversal situations. Sells are
emitted before buys in every reply, respecting the 5-position, 16-order-per-batch,
and 2-slot-latency rules.

## Determinism

There is no wall clock, no `Math.random`, no environment or network access, and
no filesystem write. Iteration is over insertion-ordered structures and arrays
sorted with explicit total comparators, so both graded executions produce the
same action log byte for byte.
Output is fully deterministic on a fixed replay input.

## Files

- `main.ts` — entrypoint and strategy.
- `vendor/makefun-bot.ts` — byte-for-byte copy of the official SDK shim.
- `LICENSE` — MIT.
