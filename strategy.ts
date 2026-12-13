// Sharpest-6h pump.fun paper bot: tight-trail clean-launch pyramid.
//
// Winner study (previous editions of this sprint series): the paid
// places concentrate on roughly 21-25 coins at about five fills each
// (entry, pyramid adds, a partial, an exit), let winners breathe, and
// harvest before graduation. Spraying hundreds of coins bleeds fees.
// So this bot only buys young launches that already show real demand,
// sizes small against the curve, adds only into strength on a deep
// curve, and leaves fast when the trade is wrong.
//
// Deterministic by construction: no clock, no randomness, no network.
// Every decision is a pure function of the batch state, so the two
// graded executions produce byte-identical order logs.

import type { BotState, OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS_PER_SOL = 1_000_000_000;

// Entry filter: a clean, young, already-trading launch. Age is in
// slots since creation; reserve is the real (not virtual) SOL side.
const MIN_AGE_SLOTS = 4;
const MAX_AGE_SLOTS = 40;
const MIN_TRADES_SEEN = 16;
const MIN_RESERVE_SOL = 30;
const MAX_RESERVE_SOL = 55;

// Sizing: clips capped at 0.99% of the real reserve (the harness cap
// is 1% per order; staying just under it avoids failed orders). The
// reserve cap binds long before the 1 SOL clip ceiling: at the 30-55
// SOL entry reserve a clip is roughly 0.30-0.54 SOL. Earlier editions
// were won at 12-17% drawdown with far larger returns than our old
// 0.08 SOL clips produced, and only the top places pay, so size is
// set by the curve, not by caution.
const CLIP_LAMPORTS = 1_000_000_000n;
const MAX_RESERVE_SHARE = 0.0099;
const MIN_BUY_LAMPORTS = 10_000_000n; // guardrail round-trip floor
const CASH_BUFFER_LAMPORTS = 5_000_000n;
const MAX_OPEN_POSITIONS = 5;
const MAX_ORDERS_PER_BATCH = 15; // harness allows 16; keep headroom

// Pyramid adds: +25% value steps, at most two, and only while the
// curve is deep. Adds on shallow curves buy the top of a dump; the
// measured split in earlier editions was losers adding at 10-12 SOL
// reserve, winners at 15 SOL or more.
const ADD_STEP = 1.25;
const MAX_ADDS = 2;
const ADD_MIN_RESERVE_SOL = 15;

// Exit stack, tuned tight because the sprint is only six hours:
// -12% hard stop, trailing exit armed at +15% and firing 8% below
// the peak value, half sold at +25%, everything sold once the real
// reserve reaches 72 SOL (graduation is 85), and a 2400-slot time
// stop so capital keeps rotating into fresh launches.
const STOP_RATIO = 0.88;
const TRAIL_ARM_RATIO = 1.15;
const TRAIL_GIVEBACK = 0.92;
const PARTIAL_AT_RATIO = 1.25;
const HARVEST_RESERVE_SOL = 72;
const TIME_STOP_SLOTS = 2400;
const SLIPPAGE_BPS = 1500;

interface Track {
  entrySlot: number;
  peakRatio: number;
  adds: number;
  nextAddRatio: number;
  partialDone: boolean;
}

const tracks = new Map<string, Track>();
const entered = new Set<string>();

// Current position value over cost, marked at the curve price.
function valueRatio(state: BotState, mint: string): number | null {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return null;
  if (pos.cost_lamports === 0n || curve.virtual_token_reserves === 0n) return null;
  const value =
    (Number(pos.token_amount) * Number(curve.virtual_quote_reserves)) /
    Number(curve.virtual_token_reserves);
  return value / Number(pos.cost_lamports);
}

function reserveSol(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL : 0;
}

// One clip, capped by reserve share and by the harness size cap.
function clipLamports(state: BotState, mint: string): bigint {
  const curve = state.curves.get(mint);
  if (!curve) return 0n;
  const shareCap = BigInt(Math.floor(Number(curve.real_quote_reserves) * MAX_RESERVE_SHARE));
  let amount = CLIP_LAMPORTS;
  if (shareCap < amount) amount = shareCap;
  const harnessCap = state.maxBuyLamports(mint);
  if (harnessCap < amount) amount = harnessCap;
  return amount;
}

function freshTrack(slot: number): Track {
  return { entrySlot: slot, peakRatio: 1, adds: 0, nextAddRatio: ADD_STEP, partialDone: false };
}

export function onBatch(state: BotState): OrderInput[] {
  const orders: OrderInput[] = [];

  // ---- exits and adds on open positions first ----------------------
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (!curve || curve.complete) continue;
    let track = tracks.get(mint);
    if (!track) {
      track = freshTrack(state.slot);
      tracks.set(mint, track);
    }
    const ratio = valueRatio(state, mint);
    if (ratio === null) continue;
    if (ratio > track.peakRatio) track.peakRatio = ratio;
    const reserve = reserveSol(state, mint);
    const heldSlots = state.slot - track.entrySlot;

    const sellAll =
      ratio <= STOP_RATIO ||
      reserve >= HARVEST_RESERVE_SOL ||
      (track.peakRatio >= TRAIL_ARM_RATIO && ratio <= track.peakRatio * TRAIL_GIVEBACK) ||
      heldSlots > TIME_STOP_SLOTS;
    if (sellAll) {
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      tracks.delete(mint);
      continue;
    }

    if (!track.partialDone && ratio >= PARTIAL_AT_RATIO) {
      track.partialDone = true;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: SLIPPAGE_BPS });
      continue;
    }

    if (
      track.adds < MAX_ADDS &&
      ratio >= track.nextAddRatio &&
      reserve >= ADD_MIN_RESERVE_SOL &&
      orders.length < MAX_ORDERS_PER_BATCH
    ) {
      const amount = clipLamports(state, mint);
      if (amount >= MIN_BUY_LAMPORTS && state.freeCashLamports() > amount + CASH_BUFFER_LAMPORTS) {
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
        track.adds += 1;
        track.nextAddRatio *= ADD_STEP;
      }
    }
  }

  // ---- fresh entries ------------------------------------------------
  // Rank candidates by trades seen (demand), then reserve depth, then
  // mint address so ties break the same way on every run.
  const candidates = [...state.curves.values()]
    .filter((curve) => {
      if (curve.complete || curve.created_slot === null) return false;
      if (entered.has(curve.mint) || state.positions.has(curve.mint)) return false;
      const age = state.slot - curve.created_slot;
      const reserve = Number(curve.real_quote_reserves) / LAMPORTS_PER_SOL;
      return (
        age >= MIN_AGE_SLOTS &&
        age <= MAX_AGE_SLOTS &&
        curve.trades >= MIN_TRADES_SEEN &&
        reserve >= MIN_RESERVE_SOL &&
        reserve <= MAX_RESERVE_SOL
      );
    })
    .sort((a, b) => {
      if (b.trades !== a.trades) return b.trades - a.trades;
      const byReserve = Number(b.real_quote_reserves - a.real_quote_reserves);
      if (byReserve !== 0) return byReserve;
      return a.mint < b.mint ? -1 : 1;
    });

  let committed = state.committedPositionCount();
  for (const curve of candidates) {
    if (committed >= MAX_OPEN_POSITIONS || orders.length >= MAX_ORDERS_PER_BATCH) break;
    const amount = clipLamports(state, curve.mint);
    if (amount < MIN_BUY_LAMPORTS) continue;
    if (state.freeCashLamports() <= amount + CASH_BUFFER_LAMPORTS) break;
    orders.push({ side: 'buy', mint: curve.mint, quote_lamports: amount, max_slippage_bps: SLIPPAGE_BPS });
    entered.add(curve.mint);
    tracks.set(curve.mint, freshTrack(state.slot));
    committed += 1;
  }

  return orders.slice(0, 16);
}
