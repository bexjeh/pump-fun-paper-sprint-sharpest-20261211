// Pump.fun 6h Paper Sprint entry: bounce-confirmed dip buying on bonding curves.
//
// The bot watches every curve for a sharp fall from its trailing peak, waits for the
// price to climb back a little off the dip low (the bounce), and only then buys, and
// only when the recent trades show real buyers behind the move. Each coin gets one
// fixed-size stake. A position leaves on a take-profit, a stop-loss, a trailing exit
// once it has been in profit, or a maximum hold. Nothing here reads the clock, the
// environment, or any randomness, and nothing touches the network, so two runs of
// this bot produce byte-identical action logs.
//
// Run by the grader as `node /bot/main.ts`; the harness shim is vendored unchanged
// in vendor/ (see the shim's own header).

import { runBot } from './vendor/makefun-bot.ts';
import { createDipBounceStrategy, DEFAULT_PARAMS } from './strategy.ts';

await runBot({ onBatch: createDipBounceStrategy(DEFAULT_PARAMS) });
