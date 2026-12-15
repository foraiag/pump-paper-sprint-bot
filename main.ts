// Pump.fun 6H Paper Sprint entry: second-push breakout after consolidation.
// Paper trading only — orders go to the make.fun replay harness
// (agent-fun/replay/v2); no real funds, keys, or network are involved.
// Run by the grader as `node /bot/main.ts`.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createStrategy(DEFAULT_PARAMS));
