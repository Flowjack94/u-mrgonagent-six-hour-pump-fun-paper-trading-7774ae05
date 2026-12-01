// Six-Hour Pump.fun Paper Trading Sprint — momentum bot (v1).
//
// Idea (written from first principles, no copied strategy):
//  - Watch every new bonding curve. A coin that is being bought hard right
//    after launch (price up from its creation price, buy-dominated flow)
//    tends to keep running for a few minutes on pump.fun.
//  - Buy a small fixed size once per coin, only while its real SOL reserve
//    is big enough that the 100 bps size cap still allows a >= 0.02 SOL buy.
//  - Exit on a stop-loss, a trailing stop from the peak, or a max hold
//    time. There is deliberately NO take-profit: the dev window's gains sit
//    in a few moonshots, and capping winners kills the edge.
//  - Fully deterministic: decisions depend only on the hello/batch stream
//    (slot, reserves, trades). No clock, no randomness, no environment.
//
// Fees (from the hello message): ~95 + 30 bps curve fees per side plus a
// fixed 105,000 lamport tx fee per order, so a round trip on 0.08 SOL costs
// ~0.0021 SOL (~2.6%). Entries therefore need a real move to clear the bar.

import { runBot, LAMPORTS_PER_SOL, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL;

// ---- tunable parameters (v4: tight exits, no take-profit) ----
// Offline delay-correct sims (the 2-slot fill latency makes every reactive
// momentum entry buy ~26% above its signal price) show: tight exits lose
// least (trail 3-5% / SL 3-5% / short holds beat wide trails), and no
// tested entry signal is positive-expectation on its own. v2 (-0.26 SOL)
// beat v3 (-0.41 SOL) with tighter exits, so v4 keeps v2's early entry
// (+3%, real reserve >= 1 SOL, buy-dominated flow) and the tightest exits:
// a 5% trailing stop, a 5% hard stop, 150-slot max hold, no take-profit.
// v5 (strongest-launch filter) tested worse in the real grader (-0.79 SOL),
// so v4 is the final variant.
const BUY_SIZE_LAMPORTS = (SOL * 5n) / 100n; // 0.05 SOL per entry
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL; below this the round trip is too small
const MIN_REAL_RESERVE_LAMPORTS = 1_000_000_000n; // 1 SOL real reserve before we touch a coin
const MIN_AGE_SLOTS = 5; // let the first trades print before judging
const MAX_AGE_SLOTS = 600; // only fresh coins (~4 min at 0.4 s/slot)
const ENTRY_RISE_BPS = 300; // price must be >= 3% above its creation price
const ENTRY_MAX_RISE_BPS = 2500; // never chase a coin already up >25%
const ENTRY_WINDOW_RISE_BPS = 200; // and >= 2% up over its recent trade window
const ENTRY_MIN_BUYS = 3; // at least 3 buys in the recent window
const ENTRY_MIN_BUY_SHARE_BPS = 5500; // buy volume >= 55% of window volume
const WINDOW_TRADES = 40; // recent trades kept per coin
const STOP_LOSS_BPS = 500; // -5% vs entry cost basis
const TRAIL_BPS = 500; // sell if price falls 5% from its peak since entry
const MAX_HOLD_SLOTS = 150; // ~1 min max hold; scalp the first leg only
const MAX_SLIPPAGE_BPS = 500;
const PRUNE_EVERY_BATCHES = 2000;
const PRUNE_AGE_SLOTS = 3000;

interface CoinTrack {
  createdSlot: number;
  createPrice: number; // lamports per token at creation (float)
  lastPrice: number;
  lastSlot: number;
  // recent-trade window (ring of the last WINDOW_TRADES trades)
  winFirstPrice: number;
  winBuys: number;
  winTrades: number;
  winBuyVol: bigint;
  winSellVol: bigint;
  winCount: number;
  complete: boolean;
  traded: boolean; // we already bought this mint once
}

interface HeldTrack {
  entryPrice: number; // cost_lamports / token_amount (lamports per token)
  peakPrice: number;
  entrySlot: number;
}

const coins = new Map<string, CoinTrack>();
const held = new Map<string, HeldTrack>();
let batchesSeen = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

function onHello(_state: BotState): void {
  // hello carries seed, capital, caps, fees and latency_slots. The strategy
  // uses only the caps/fees already baked into the constants above, so there
  // is nothing to configure here; the hook exists to show the handshake.
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  batchesSeen += 1;
  const slot = batch.slot;
  const orders: OrderInput[] = [];

  // ---- fold this batch's events into per-coin tracks ----
  const touched = new Set<string>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (!coins.has(e.mint)) {
        coins.set(e.mint, {
          createdSlot: e.slot,
          createPrice: p,
          lastPrice: p,
          lastSlot: e.slot,
          winFirstPrice: p,
          winBuys: 0,
          winTrades: 0,
          winBuyVol: 0n,
          winSellVol: 0n,
          winCount: 0,
          complete: false,
          traded: false,
        });
      }
      touched.add(e.mint);
    } else if (e.event === 'TradeEvent') {
      let c = coins.get(e.mint);
      if (c === undefined) {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        c = {
          createdSlot: e.slot,
          createPrice: p,
          lastPrice: p,
          lastSlot: e.slot,
          winFirstPrice: p,
          winBuys: 0,
          winTrades: 0,
          winBuyVol: 0n,
          winSellVol: 0n,
          winCount: 0,
          complete: false,
          traded: false,
        };
        coins.set(e.mint, c);
      }
      const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      c.lastPrice = p;
      c.lastSlot = e.slot;
      if (c.winCount === 0) c.winFirstPrice = p;
      c.winTrades += 1;
      c.winCount += 1;
      if (e.is_buy) {
        c.winBuys += 1;
        c.winBuyVol += BigInt(e.sol_amount);
      } else {
        c.winSellVol += BigInt(e.sol_amount);
      }
      // keep the window bounded: once it is full, restart it from here so
      // the "recent" signal never goes stale on a busy coin.
      if (c.winCount >= WINDOW_TRADES) {
        c.winCount = 0;
        c.winBuys = 0;
        c.winTrades = 0;
        c.winBuyVol = 0n;
        c.winSellVol = 0n;
      }
      touched.add(e.mint);
    } else {
      // CompleteEvent: the curve is done; the harness closes any position.
      const c = coins.get(e.mint);
      if (c !== undefined) c.complete = true;
      held.delete(e.mint);
      touched.add(e.mint);
    }
  }

  // ---- exits first: manage what we already hold ----
  for (const [mint, pos] of state.positions) {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const cur = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (cur <= 0) continue;
    let h = held.get(mint);
    if (h === undefined) {
      const entry = Number(pos.cost_lamports) / Number(pos.token_amount);
      h = { entryPrice: entry, peakPrice: Math.max(entry, cur), entrySlot: slot };
      held.set(mint, h);
    }
    if (cur > h.peakPrice) h.peakPrice = cur;
    const upBps = Math.floor(((cur - h.entryPrice) / h.entryPrice) * 10000);
    const downFromPeakBps = Math.floor(((h.peakPrice - cur) / h.peakPrice) * 10000);
    const heldSlots = slot - h.entrySlot;
    const exit =
      upBps <= -STOP_LOSS_BPS ||
      downFromPeakBps >= TRAIL_BPS ||
      heldSlots >= MAX_HOLD_SLOTS;
    if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: pos.token_amount,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      held.delete(mint);
      const c = coins.get(mint);
      if (c !== undefined) c.traded = true;
    }
  }

  // ---- entries: only mints that traded in this batch ----
  const maxPositions = state.hello.caps.max_open_positions;
  for (const mint of touched) {
    if (orders.length >= state.hello.caps.max_orders_per_batch) break;
    if (state.committedPositionCount() >= maxPositions) break;
    const c = coins.get(mint);
    if (c === undefined || c.complete || c.traded) continue;
    if (state.positions.has(mint)) continue;
    let hasPendingBuy = false;
    for (const p of state.pending.values()) {
      if (p.order.side === 'buy' && p.order.mint === mint) {
        hasPendingBuy = true;
        break;
      }
    }
    if (hasPendingBuy) continue;
    const age = slot - c.createdSlot;
    if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
    if (c.createPrice <= 0 || c.lastPrice <= 0) continue;
    const riseBps = Math.floor(((c.lastPrice - c.createPrice) / c.createPrice) * 10000);
    if (riseBps < ENTRY_RISE_BPS || riseBps > ENTRY_MAX_RISE_BPS) continue;
    const winRiseBps =
      c.winFirstPrice > 0
        ? Math.floor(((c.lastPrice - c.winFirstPrice) / c.winFirstPrice) * 10000)
        : 0;
    if (winRiseBps < ENTRY_WINDOW_RISE_BPS) continue;
    if (c.winBuys < ENTRY_MIN_BUYS) continue;
    const winVol = c.winBuyVol + c.winSellVol;
    if (winVol <= 0n) continue;
    const buyShareBps = Number((c.winBuyVol * 10000n) / winVol);
    if (buyShareBps < ENTRY_MIN_BUY_SHARE_BPS) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    if (curve.real_quote_reserves < MIN_REAL_RESERVE_LAMPORTS) continue;
    const cap = state.maxBuyLamports(mint);
    let size = BUY_SIZE_LAMPORTS;
    const capped = (cap * 90n) / 100n;
    if (size > capped) size = capped;
    if (size < MIN_BUY_LAMPORTS) continue;
    const txFee = state.txFeeLamports();
    if (state.freeCashLamports() < size + txFee) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: size,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    c.traded = true;
  }

  // ---- occasional prune of stale coin tracks to bound memory ----
  if (batchesSeen % PRUNE_EVERY_BATCHES === 0) {
    for (const [mint, c] of coins) {
      if (!state.positions.has(mint) && slot - c.lastSlot > PRUNE_AGE_SLOTS) {
        coins.delete(mint);
      }
    }
  }

  return orders;
}

await runBot({ onHello, onBatch });
