[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/foraiag/pump-paper-sprint-bot/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/foraiag/pump-paper-sprint-bot/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Second-Push Breakout — Pump.fun 6H Paper Sprint

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/foraiag/pump-paper-sprint-bot/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/foraiag/pump-paper-sprint-bot/reward.svg)

Competition: https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`), ranked by net PnL over a 6-hour pump.fun replay
window with 10 SOL of paper capital. No real funds, keys, wallets, or network
access are used; orders go only to the replay harness.

## Strategy

Distinct from a plain momentum bot (which buys accelerating inflow on a rising
tape), this bot buys the **second push**:

1. The coin is at least ~5 minutes old and holds 10–85 SOL of real reserve.
2. It consolidated sideways for ~5 minutes (price range within 1.2x, at
   least 8 trades) after its first run.
3. Price breaks the consolidation high by 3–45% on a ~30-second burst whose
   buy volume is at least 2.2x the consolidation baseline rate, spread over
   at least 5 distinct buyers, no wallet over 40% of burst buys, buys at
   least 65% of burst volume, and the creator has not sold recently.
4. Entry is staged: half the 1.2 SOL stake first (within the harness's
   1%-of-real-reserve per-batch cap), adds only on a higher high.
5. Exits: -14% stop, 18% trailing stop armed after +30%, soft/hard time
   stops, creator-sell exit, and a stale-tape exit.
6. If the pace of distinct coins traded projects below the 20-coin
   round-trip guardrail, a tiny 0.011 SOL qualifier probe in a liquid,
   non-crashing curve keeps the guardrail reachable.

Everything is a pure function of the batch stream — no clock, randomness,
environment, or I/O — so the two graded executions match byte for byte.

## Layout

- `main.ts` — entrypoint (`node main.ts`)
- `strategy.ts` — the strategy
- `vendor/makefun-bot.ts` — the kit's SDK shim, vendored byte for byte
