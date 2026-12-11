// Bounce-confirmed dip buying on pump.fun bonding curves.
//
// The idea: a curve that ran up, fell hard, and then started climbing again off its
// low — with buyers visibly stepping in — often gives back part of the fall. The bot
// therefore buys only after three things line up on the same coin:
//
//   1. a dip: the price fell at least `dipMin` (and at most `dipMax`) below its
//      trailing peak inside `highWindow` slots;
//   2. a bounce: the price climbed back at least `bounceBack` above the lowest
//      price seen since that peak;
//   3. flow: among the last `flowTrades` trades at least `minBuys` are buys, the
//      net SOL flow is not negative, and the latest trade is a buy.
//
// Each coin gets exactly one fixed stake (`stakeLamports`), never averaged down.
// A position is sold whole when any exit fires: take-profit, stop-loss, a trailing
// exit once the position has been in profit, or the maximum hold. After an exit the
// coin rests for `cooldownSlots` before it can be bought again.
//
// Everything is a pure function of the batches the harness sends: no clock, no
// randomness, no environment, no network, so the two graded runs agree exactly.

import type { Batch, BotState, Mark, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface DipBounceParams {
  /** Lookback (slots) for the trailing peak the dip is measured from. */
  highWindow: number;
  /** Enter when the price is at least this far below the trailing peak (fraction). */
  dipMin: number;
  /** ...and at most this far below it (beyond that it is a collapse, not a dip). */
  dipMax: number;
  /** The price must climb back this far above the dip low before buying (fraction). */
  bounceBack: number;
  /** The curve must hold at least this much real SOL (lamports) at decision time. */
  minRealSol: bigint;
  /** The real SOL at the trailing peak must be at least this (lamports). */
  minPeakRealSol: bigint;
  /** How many recent trades the flow check looks at. */
  flowTrades: number;
  /** Of those, at least this many must be buys. */
  minBuys: number;
  /** Net SOL bought over those trades must be at least this (lamports). */
  minNetFlow: bigint;
  /** The latest trade must be a buy. */
  lastMustBeBuy: boolean;
  /** Lamports spent on each new position (capped by the per-reply size cap). */
  stakeLamports: bigint;
  /** Smallest buy worth sending (one order costs 105k lamports in tx fees). */
  minBuyLamports: bigint;
  /** Take profit when liquidation value reaches cost * (1 + takeProfit). */
  takeProfit: number;
  /** Stop when liquidation value falls to cost * (1 - stopLoss). */
  stopLoss: number;
  /** Once the best gain reaches this, the trailing exit arms (fraction). */
  trailArm: number;
  /** Exit when the gain falls this far below its best (fraction). */
  trailDrop: number;
  /** Exit after holding this many slots regardless. */
  maxHoldSlots: number;
  /** After an exit, ignore the coin for this many slots. */
  cooldownSlots: number;
  /** Slippage tolerance on buys and on sells (bps). */
  buySlippageBps: number;
  sellSlippageBps: number;
  /** Most new entries per reply. */
  maxEntriesPerBatch: number;
}

/** Starting point, tuned on the dev window across a broad plateau (not a sharp
 *  peak): a 1500-slot (~10 min) trailing peak, a 30-50% dip with an 8% bounce
 *  back, buyer flow of 3 of the last 6 trades, a 0.5 SOL stake on curves holding
 *  at least 10 SOL, a 40% take-profit with a 12% stop, and a trailing exit that
 *  arms at +10% and fires 12% below the best gain. Measured on the dev window:
 *  about +1.0 SOL net, ~93 round trips over ~54 coins, max drawdown ~0.03, and
 *  still positive at double fees. */
export const DEFAULT_PARAMS: DipBounceParams = {
  highWindow: 1500,
  dipMin: 0.3,
  dipMax: 0.5,
  bounceBack: 0.08,
  minRealSol: 10_000_000_000n,
  minPeakRealSol: 10_000_000_000n,
  flowTrades: 6,
  minBuys: 3,
  minNetFlow: 0n,
  lastMustBeBuy: true,
  stakeLamports: 500_000_000n,
  minBuyLamports: 8_000_000n,
  takeProfit: 0.4,
  stopLoss: 0.12,
  trailArm: 0.1,
  trailDrop: 0.12,
  maxHoldSlots: 1200,
  cooldownSlots: 300,
  buySlippageBps: 500,
  sellSlippageBps: 3000,
  maxEntriesPerBatch: 2,
};

/** One trade as the bot remembers it. */
interface SeenTrade {
  slot: number;
  /** virtual SOL / virtual tokens: the marginal price at this trade. */
  price: number;
  realSol: bigint;
  isBuy: boolean;
  sol: bigint;
}

/** Everything the bot remembers about one mint. */
interface MintMemory {
  trades: SeenTrade[];
  /** Lowest price since the trailing peak started the current dip, else 0. */
  dipLow: number;
  /** The dip is live: price is inside [dipMin, dipMax] below the trailing peak. */
  dipping: boolean;
  /** The bounce fired: price climbed bounceBack above dipLow. */
  bounced: boolean;
  /** Slot the current position was opened, or -1. */
  entrySlot: number;
  /** Best gain (fraction over cost) seen while holding, for the trailing exit. */
  bestGain: number;
  /** A sell is in flight: do not send another. */
  exiting: boolean;
  /** Slot until which the coin is ignored after an exit. */
  coolUntil: number;
}

/** Curve fees the liquidation value deducts: 95 bps protocol + 30 bps creator. */
const TOTAL_FEE_BPS = 125n;
const BPS = 10_000n;

/**
 * The per-reply buy cap, with a small margin: the harness measures it against the
 * reserves shifted by our own earlier flow on the coin, which can sit a little
 * below the reserves the SDK reports.
 */
function buyCap(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * 97n) / 100n;
}

/**
 * What selling `tokens` would pay, curve fees deducted, against the reserves the
 * harness marks for the mint. Returns 0 when the mint has no mark this batch.
 */
function liquidationValue(mark: Mark | undefined, tokens: bigint): bigint {
  if (mark === undefined) return 0n;
  const vq = BigInt(mark.virtual_quote_reserves);
  const vt = BigInt(mark.virtual_token_reserves);
  const rq = BigInt(mark.real_quote_reserves);
  if (vt + tokens === 0n) return 0n;
  let quote = (tokens * vq) / (vt + tokens);
  if (quote > rq) quote = rq;
  return quote - (quote * TOTAL_FEE_BPS + BPS - 1n) / BPS;
}

export function createDipBounceStrategy(p: DipBounceParams = DEFAULT_PARAMS) {
  const memory = new Map<Pubkey, MintMemory>();
  const recall = (mint: Pubkey): MintMemory => {
    let m = memory.get(mint);
    if (m === undefined) {
      m = { trades: [], dipLow: 0, dipping: false, bounced: false, entrySlot: -1, bestGain: 0, exiting: false, coolUntil: -1 };
      memory.set(mint, m);
    }
    return m;
  };

  return function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const slot = batch.slot;
    const traded: Pubkey[] = [];
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent') continue;
      const m = recall(e.mint);
      const vt = BigInt(e.virtual_token_reserves);
      const price = vt === 0n ? 0 : Number(BigInt(e.virtual_quote_reserves)) / Number(vt);
      m.trades.push({ slot, price, realSol: BigInt(e.real_quote_reserves), isBuy: e.is_buy, sol: BigInt(e.sol_amount) });
      if (m.trades.length > 600) m.trades.splice(0, m.trades.length - 600);
      if (traded[traded.length - 1] !== e.mint && !traded.includes(e.mint)) traded.push(e.mint);
    }

    // A resolved fill may free a coin for a fresh entry or start its cooldown.
    for (const f of batch.fills) {
      const m = memory.get(f.mint);
      if (m === undefined) continue;
      if (f.side === 'sell') {
        m.exiting = false;
        if (!state.positions.has(f.mint)) {
          m.entrySlot = -1;
          m.bestGain = 0;
          m.coolUntil = slot + p.cooldownSlots;
        }
      } else if (f.status !== 'filled' && !state.positions.has(f.mint)) {
        // The opening buy never filled: forget the entry so it can be retried.
        let stillPending = false;
        for (const o of state.pending.values()) if (o.order.mint === f.mint) stillPending = true;
        if (!stillPending) {
          m.entrySlot = -1;
          m.bestGain = 0;
        }
      }
    }

    const orders: OrderInput[] = [];
    const cap = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    const marks = new Map<Pubkey, Mark>();
    for (const mk of batch.marks) marks.set(mk.mint, mk);
    const pendingMints = new Set<Pubkey>();
    for (const o of state.pending.values()) pendingMints.add(o.order.mint);

    // 1. Exits on held positions, in mint order so the reply is deterministic.
    for (const mint of [...state.positions.keys()].sort()) {
      if (orders.length >= cap) break;
      const h = state.positions.get(mint)!;
      const m = recall(mint);
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (m.exiting || pendingMints.has(mint)) continue;
      const value = liquidationValue(marks.get(mint), h.token_amount);
      if (value === 0n || h.cost_lamports === 0n) continue;
      const gain = Number(value - h.cost_lamports) / Number(h.cost_lamports);
      if (gain > m.bestGain) m.bestGain = gain;
      const entrySlot = m.entrySlot < 0 ? slot : m.entrySlot;
      const trailing = m.bestGain >= p.trailArm && gain <= m.bestGain - p.trailDrop;
      const stale = slot - entrySlot >= p.maxHoldSlots;
      if (gain >= p.takeProfit || gain <= -p.stopLoss || trailing || stale) {
        orders.push({ side: 'sell', mint, token_amount: h.token_amount, max_slippage_bps: p.sellSlippageBps });
        m.exiting = true;
      }
    }

    // 2. New entries on coins that traded this slot.
    let entries = 0;
    let open = state.committedPositionCount();
    for (const mint of traded) {
      if (orders.length >= cap || entries >= p.maxEntriesPerBatch) break;
      if (open >= state.hello.caps.max_open_positions) break;
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const m = recall(mint);
      if (slot < m.coolUntil) continue;
      const trades = m.trades;
      if (trades.length < p.flowTrades) continue;
      const last = trades[trades.length - 1]!;

      // Trailing peak inside the window, and the real SOL that peak carried.
      let peak = 0;
      let peakReal = 0n;
      let peakSlot = -1;
      for (let i = trades.length - 1; i >= 0; i--) {
        const t = trades[i]!;
        if (slot - t.slot > p.highWindow) break;
        if (t.price > peak) {
          peak = t.price;
          peakReal = t.realSol;
          peakSlot = t.slot;
        }
      }
      if (peak <= 0 || peakReal < p.minPeakRealSol) continue;
      if (last.realSol < p.minRealSol) continue;

      // Track the dip: lowest price since the peak, and whether the bounce fired.
      const dip = 1 - last.price / peak;
      if (dip < p.dipMin) {
        // The dip is over (price recovered) or never started: reset.
        m.dipping = false;
        m.bounced = false;
        m.dipLow = 0;
        continue;
      }
      if (dip > p.dipMax) {
        // A collapse, not a dip: stay out until a fresh peak forms.
        m.dipping = false;
        m.bounced = false;
        m.dipLow = 0;
        continue;
      }
      if (!m.dipping) {
        m.dipping = true;
        m.dipLow = last.price;
        m.bounced = false;
      } else if (last.price < m.dipLow) {
        m.dipLow = last.price;
        m.bounced = false;
      }
      if (!m.bounced && last.price >= m.dipLow * (1 + p.bounceBack)) m.bounced = true;
      if (!m.bounced) continue;
      void peakSlot;

      // Flow: buyers are still stepping in.
      let buys = 0;
      let net = 0n;
      for (let i = trades.length - p.flowTrades; i < trades.length; i++) {
        const t = trades[i]!;
        if (t.isBuy) {
          buys++;
          net += t.sol;
        } else {
          net -= t.sol;
        }
      }
      if (buys < p.minBuys || net < p.minNetFlow) continue;
      if (p.lastMustBeBuy && !last.isBuy) continue;

      let amount = p.stakeLamports;
      const sizeCap = buyCap(state, mint);
      if (amount > sizeCap) amount = sizeCap;
      if (amount < p.minBuyLamports) continue;
      if (state.freeCashLamports() - amount - tx < 0n) continue;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: p.buySlippageBps });
      m.entrySlot = slot;
      m.bestGain = 0;
      m.exiting = false;
      m.dipping = false;
      m.bounced = false;
      m.dipLow = 0;
      pendingMints.add(mint);
      entries++;
      open++;
    }
    return orders;
  };
}
