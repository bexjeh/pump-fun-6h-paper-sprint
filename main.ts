// Pump.fun 6H Paper Sprint entry: a deterministic two-leg paper-trading
// bot. The chaser leg buys coins approaching bonding-curve completion; the
// sniper leg buys screened fresh launches. See strategy.ts for the rules.
// The grader runs `node /bot/main.ts` with this directory mounted at /bot.

import { runBot } from './vendor/makefun-bot.ts';
import { createSprintBot, DEFAULT_PARAMS } from './strategy.ts';

await runBot(createSprintBot(DEFAULT_PARAMS));
