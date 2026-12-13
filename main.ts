// Entrypoint for the pump.fun paper sprint bot.
// Protocol: the harness says hello, then sends one batch per slot and
// expects orders back for that slot. The vendored shim owns the wire
// format; strategy.ts owns every trading decision.
import { runBot } from './vendor/makefun-bot.ts';
import { onBatch } from './strategy.ts';

await runBot({ onBatch: (state) => onBatch(state) });
