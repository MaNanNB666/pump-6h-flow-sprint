// Pump.fun flow sprint — deterministic paper-trading bot for make.fun's
// pumpfun-replay harness (agent-fun/replay/v2). Paper SOL only; no clock,
// no randomness, no network. The same hello/batch stream always produces
// the same orders.
//
// Idea: only buy coins that already proved demand — some age, real SOL in
// the curve, many distinct buyers, buy-dominant recent flow, price up but
// not vertical and not far off its peak. Small fixed tickets (0.03 SOL),
// at most five positions and 0.30 SOL of exposure, mechanical exits.
// Guardrails in view: round trips of at least 0.01 SOL on at least 20
// distinct mints, drawdown far under the 50% cap.
import { runBot, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, OrderInput } from './vendor/makefun-bot.ts';

const TICKET = (LAMPORTS_PER_SOL * 3n) / 100n;      // 0.03 SOL
const MIN_TICKET = (LAMPORTS_PER_SOL * 12n) / 1000n; // 0.012 SOL
const MAX_EXPOSURE = (LAMPORTS_PER_SOL * 30n) / 100n; // 0.30 SOL
const MAX_BUYS = 80;

interface Stats {
  created: number;
  firstPrice: number;
  peakPrice: number;
  lastSlot: number;
  trades: number;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  creator: string;
  creatorBuy: number;
  flow: { slot: number; buy: number; sell: number }[];
}

const stats = new Map<string, Stats>();
const tradedBefore = new Set<string>();
const pendingSell = new Set<string>();
const entrySlot = new Map<string, number>();
const peakRatio = new Map<string, number>();
let firstSlot = -1;
let buysSent = 0;

function priceOf(vq: bigint, vt: bigint): number {
  return vt > 0n ? Number(vq) / Number(vt) : 0;
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot < 0) firstSlot = batch.slot;
    const slot = batch.slot;
    const touched = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.side === 'sell') {
        pendingSell.delete(fill.mint);
        if (fill.status === 'filled') {
          entrySlot.delete(fill.mint);
          peakRatio.delete(fill.mint);
        }
      } else if (fill.status === 'filled' && !entrySlot.has(fill.mint)) {
        entrySlot.set(fill.mint, slot);
      }
    }

    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        stats.set(event.mint, {
          created: event.slot,
          firstPrice: priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves)),
          peakPrice: 0,
          lastSlot: event.slot,
          trades: 0,
          buyers: new Set(),
          buyVol: 0,
          sellVol: 0,
          creator: event.creator,
          creatorBuy: 0,
          flow: [],
        });
      } else if (event.event === 'TradeEvent') {
        let s = stats.get(event.mint);
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (!s) {
          s = {
            created: event.slot, firstPrice: price, peakPrice: price, lastSlot: event.slot,
            trades: 0, buyers: new Set(), buyVol: 0, sellVol: 0,
            creator: event.creator, creatorBuy: 0, flow: [],
          };
          stats.set(event.mint, s);
        }
        const sol = Number(BigInt(event.quote_amount)) / 1e9;
        s.trades += 1;
        s.lastSlot = event.slot;
        if (price > s.peakPrice) s.peakPrice = price;
        if (s.firstPrice === 0) s.firstPrice = price;
        if (event.is_buy) {
          s.buyVol += sol;
          if (s.buyers.size < 400) s.buyers.add(event.user);
          if (event.user === s.creator) s.creatorBuy += sol;
          s.flow.push({ slot: event.slot, buy: sol, sell: 0 });
        } else {
          s.sellVol += sol;
          s.flow.push({ slot: event.slot, buy: 0, sell: sol });
        }
        if (s.flow.length > 600) s.flow.splice(0, s.flow.length - 600);
        touched.add(event.mint);
      }
    }

    // Forget stale coins we do not hold, so memory stays bounded over 24h.
    if (batch.seq % 4000 === 3999) {
      for (const [mint, s] of stats) {
        if (!state.positions.has(mint) && slot - s.lastSlot > 6000) stats.delete(mint);
      }
    }

    const orders: OrderInput[] = [];
    const lateWindow = slot - firstSlot > 205000;
    const flatten = slot - firstSlot > 212000;

    // Exits first, so a flatten/stop is never crowded out by new buys.
    for (const [mint, holding] of state.positions) {
      if (pendingSell.has(mint) || holding.token_amount === 0n) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const value = curve.virtual_token_reserves > 0n
        ? (holding.token_amount * curve.virtual_quote_reserves) / curve.virtual_token_reserves
        : 0n;
      const ratio = holding.cost_lamports > 0n ? Number(value) / Number(holding.cost_lamports) : 1;
      const peak = Math.max(peakRatio.get(mint) ?? ratio, ratio);
      peakRatio.set(mint, peak);
      const heldFor = slot - (entrySlot.get(mint) ?? slot);
      const s = stats.get(mint);
      const quiet = s !== undefined && slot - s.lastSlot > 900;
      const exit =
        flatten ||
        ratio >= 1.28 ||
        ratio <= 0.88 ||
        (peak >= 1.15 && ratio <= peak * 0.9) ||
        heldFor > 1800 ||
        (quiet && ratio < 1.02);
      if (exit) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: 1500 });
        pendingSell.add(mint);
      }
    }

    if (lateWindow || buysSent >= MAX_BUYS) return orders.slice(0, 16);

    let exposure = 0n;
    for (const holding of state.positions.values()) exposure += holding.cost_lamports;
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'buy') exposure += BigInt(pending.order.quote_lamports);
    }
    let room = state.hello.caps.max_open_positions - state.committedPositionCount();
    if (room <= 0 || exposure >= MAX_EXPOSURE) return orders.slice(0, 16);

    const candidates: { mint: string; score: number }[] = [];
    for (const mint of touched) {
      if (tradedBefore.has(mint) || state.positions.has(mint)) continue;
      const s = stats.get(mint);
      const curve = state.curves.get(mint);
      if (!s || !curve || curve.complete) continue;
      const age = slot - s.created;
      if (age < 60 || age > 20000) continue;
      if (curve.real_quote_reserves < 2500000000n) continue; // 2.5 SOL real
      if (s.trades < 15 || s.buyers.size < 6) continue;
      let recentBuy = 0;
      let recentSell = 0;
      for (const f of s.flow) {
        if (slot - f.slot <= 800) {
          recentBuy += f.buy;
          recentSell += f.sell;
        }
      }
      if (recentBuy < 0.8 || recentBuy < 1.4 * recentSell) continue;
      if (s.buyVol > 0 && s.creatorBuy > 0.4 * s.buyVol) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (s.firstPrice <= 0 || price <= 0) continue;
      const change = price / s.firstPrice;
      if (change < 1.03 || change > 2.2) continue;
      if (s.peakPrice > 0 && price < 0.92 * s.peakPrice) continue;
      const score = recentBuy - recentSell + 0.05 * s.buyers.size;
      candidates.push({ mint, score });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));

    let sentThisBatch = 0;
    for (const candidate of candidates) {
      if (room <= 0 || sentThisBatch >= 2 || buysSent >= MAX_BUYS) break;
      if (exposure + MIN_TICKET > MAX_EXPOSURE) break;
      const cap = state.maxBuyLamports(candidate.mint);
      let size = TICKET;
      const capped = (cap * 95n) / 100n;
      if (size > capped) size = capped;
      if (size < MIN_TICKET) continue;
      if (size > state.freeCashLamports()) continue;
      orders.push({ side: 'buy', mint: candidate.mint, quote_lamports: size, max_slippage_bps: 1200 });
      tradedBefore.add(candidate.mint);
      exposure += size;
      room -= 1;
      sentThisBatch += 1;
      buysSent += 1;
    }
    return orders.slice(0, 16);
  },
});
