// Pump.fun Flow Sprint — deterministic paper bot (agent-fun/replay/v2).
// Never chase a launch: wait for proven demand (age, distinct buyers,
// buy-dominant flow, price up moderately), take one small ticket, and let
// mechanical exits decide. No randomness, no clock, harness I/O only.
import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const TICKET = 30_000_000n, MAX_EXPOSURE = 300_000_000n; // 0.03 / 0.30 SOL
const MAX_POSITIONS = 5, MAX_BUYS = 80, TARGET_ROUND_TRIPS = 20;
const MIN_AGE = 50, MAX_AGE = 6_000;      // slots: skip snipers, skip stale
const MIN_BUYERS = 12, MIN_TRADES = 18, MIN_REAL_SOL = 2_000_000_000n;
const FLOW_WINDOW = 600, MIN_BUY_SHARE = 0.65; // recent flow, slots / share
const MIN_RUN = 1.08, MAX_RUN = 3.0;      // price vs first seen: up, not vertical
const TAKE_PROFIT = 1.28, STOP_LOSS = 0.88;    // +28% / -12%
const TRAIL_ARM = 1.15, TRAIL_GIVEBACK = 0.92; // arm +15%, exit 8% off peak
const TIMEOUT = 4_500, LOSS_CAP = -120_000_000n; // ~30min hold; -0.12 SOL halt

interface Flow { slot: number; buy: boolean; lamports: bigint; user: string }
interface MintStats { firstSlot: number; lastSlot: number; firstPrice: number;
  peakPrice: number; buyers: Set<string>; trades: number; buyVol: bigint;
  sellVol: bigint; flow: Flow[]; complete: boolean }
interface Held { entryPrice: number; entrySlot: number; peakPrice: number; cost: bigint }

const stats = new Map<string, MintStats>(), held = new Map<string, Held>();
const boughtMints = new Set<string>(); // one shot per mint: breadth, not averaging
let buysSent = 0, roundTrips = 0, realized = 0n, initialCash = 0n;

// Lamports per token from virtual reserves (float is fine for ratios).
const priceOf = (vQ: bigint, vT: bigint) => (vT > 0n ? Number(vQ) / Number(vT) : 0);
function curvePrice(state: BotState, mint: string): number {
  const c = state.curves.get(mint);
  return c ? priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) : 0;
}
function statFor(mint: string, slot: number, price: number): MintStats {
  let s = stats.get(mint);
  if (!s) {
    s = { firstSlot: slot, lastSlot: slot, firstPrice: price, peakPrice: price,
      buyers: new Set(), trades: 0, buyVol: 0n, sellVol: 0n, flow: [], complete: false };
    stats.set(mint, s);
  }
  if (s.firstPrice <= 0 && price > 0) s.firstPrice = price;
  s.lastSlot = Math.max(s.lastSlot, slot);
  if (price > s.peakPrice) s.peakPrice = price;
  return s;
}

function ingest(batch: Batch): void {
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      statFor(ev.mint, ev.slot, priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves)));
    } else if (ev.event === 'CompleteEvent') {
      const s = stats.get(ev.mint); if (s) s.complete = true;
    } else {
      const price = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      const s = statFor(ev.mint, ev.slot, price);
      const amt = BigInt(ev.quote_amount || ev.sol_amount);
      s.trades++;
      if (ev.is_buy) { s.buyers.add(ev.user); s.buyVol += amt; } else s.sellVol += amt;
      s.flow.push({ slot: ev.slot, buy: ev.is_buy, lamports: amt, user: ev.user });
      while (s.flow.length && s.flow[0].slot < batch.slot - FLOW_WINDOW) s.flow.shift();
    }
  }
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy' && BigInt(f.token_amount) > 0n) {
      const p = Number(BigInt(f.quote_lamports)) / Number(BigInt(f.token_amount));
      held.set(f.mint, { entryPrice: p, entrySlot: f.slot, peakPrice: p, cost: BigInt(f.quote_lamports) });
    } else if (f.side === 'sell') {
      const h = held.get(f.mint);
      if (h) { realized += BigInt(f.quote_lamports) - h.cost; roundTrips++; held.delete(f.mint); }
    }
  }
  // Bound memory: forget curves idle far beyond the entry age window.
  if (stats.size > 4000) for (const [m, s] of stats)
    if (!held.has(m) && s.lastSlot < batch.slot - MAX_AGE) stats.delete(m);
}

function recentFlow(s: MintStats): { buy: bigint; sell: bigint; buyers: number } {
  let buy = 0n, sell = 0n; const users = new Set<string>();
  for (const f of s.flow) if (f.buy) { buy += f.lamports; users.add(f.user); } else sell += f.lamports;
  return { buy, sell, buyers: users.size };
}
function onBatch(state: BotState, batch: Batch): OrderInput[] {
  ingest(batch);
  const orders: OrderInput[] = [];
  const pendingMints = new Set([...state.pending.values()].map((p) => p.order.mint));
  // --- exits first: mechanical, no discretion ---
  for (const [mint, pos] of state.positions) {
    const price = curvePrice(state, mint);
    if (price <= 0 || pendingMints.has(mint) || state.curves.get(mint)?.complete) continue;
    let h = held.get(mint);
    if (!h) { // fill seen before tracking started: reconstruct from account cost
      const p = Number(pos.cost_lamports) / Math.max(1, Number(pos.token_amount));
      h = { entryPrice: p, entrySlot: batch.slot, peakPrice: price, cost: pos.cost_lamports };
      held.set(mint, h);
    }
    h.peakPrice = Math.max(h.peakPrice, price);
    const ratio = price / h.entryPrice;
    const exit = ratio >= TAKE_PROFIT || ratio <= STOP_LOSS
      || (h.peakPrice >= h.entryPrice * TRAIL_ARM && price <= h.peakPrice * TRAIL_GIVEBACK)
      || batch.slot - h.entrySlot >= TIMEOUT;
    if (exit) orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 1500 });
  }
  // --- guardrails before any new risk ---
  let exposure = 0n, pendingBuys = 0;
  for (const pos of state.positions.values()) exposure += pos.cost_lamports;
  for (const p of state.pending.values())
    if (p.order.side === 'buy') { exposure += BigInt(p.order.quote_lamports); pendingBuys++; }
  let equity = state.cash;
  for (const [mint, pos] of state.positions) equity += BigInt(Math.floor(Number(pos.token_amount) * curvePrice(state, mint)));
  const halted = realized <= LOSS_CAP || (initialCash > 0n && equity < initialCash - 200_000_000n);
  // Same-batch sells don't free a slot until their fill lands.
  const room = Math.min(MAX_POSITIONS, state.hello.caps.max_open_positions) - state.positions.size - pendingBuys;
  if (halted || buysSent >= MAX_BUYS || room <= 0) return orders;
  // Base bar until 20 round trips are in reach; stronger tape after that.
  const breadth = roundTrips + held.size < TARGET_ROUND_TRIPS;
  const minBuyers = breadth ? MIN_BUYERS : MIN_BUYERS + 4;
  const minShare = breadth ? MIN_BUY_SHARE : MIN_BUY_SHARE + 0.05;
  const candidates: { mint: string; score: number }[] = [];
  for (const [mint, s] of stats) {
    const curve = state.curves.get(mint);
    if (!curve || s.complete || curve.complete || boughtMints.has(mint) || pendingMints.has(mint)) continue;
    const age = batch.slot - (curve.created_slot ?? s.firstSlot);
    const price = curvePrice(state, mint);
    if (age < MIN_AGE || age > MAX_AGE || price <= 0 || s.firstPrice <= 0) continue;
    if (s.buyers.size < minBuyers || s.trades < MIN_TRADES) continue;
    if (curve.real_quote_reserves < MIN_REAL_SOL || state.maxBuyLamports(mint) < TICKET) continue;
    const run = price / s.firstPrice;
    if (run < MIN_RUN || run > MAX_RUN || price < s.peakPrice * 0.82) continue; // up, not vertical, not dumping
    const flow = recentFlow(s);
    const total = flow.buy + flow.sell;
    if (total <= 0n || flow.buy < 800_000_000n || flow.buyers < 6) continue;
    const share = Number(flow.buy) / Number(total);
    if (share < minShare || s.buyVol <= s.sellVol) continue;
    candidates.push({ mint, score: s.buyers.size + flow.buyers * 2 + share * 10 });
  }
  candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
  const maxOrders = Math.max(0, state.hello.caps.max_orders_per_batch - orders.length);
  for (const c of candidates.slice(0, Math.min(room, maxOrders))) {
    if (buysSent >= MAX_BUYS || exposure + TICKET > MAX_EXPOSURE) break;
    if (state.freeCashLamports() < TICKET * BigInt(1 + pendingBuys)) break;
    orders.push({ side: 'buy', mint: c.mint, quote_lamports: TICKET, max_slippage_bps: 1000 });
    boughtMints.add(c.mint); buysSent++; pendingBuys++; exposure += TICKET;
  }
  return orders;
}

await runBot({ onHello(state) { initialCash = state.cash; }, onBatch });

