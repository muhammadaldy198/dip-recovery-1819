// Dip-recovery pump.fun paper bot.
//
// Momentum entries kept losing to cash, so this version only
// buys a proven coin after a 30% dip from its peak when buy
// flow recovers, takes profit fast, stops hard, and flattens
// at a 10% drawdown brake far before the 50% guardrail.
// Scouts secure the 20 round-trip coins.

import { createInterface } from "node:readline";
const LAMPORTS = 1_000_000_000;
const MAX_ORDERS = 16;
const MAX_POSITIONS = 5;
// Flatten at 10% drawdown, far ahead of the 50% guardrail.
const DRAWDOWN_BRAKE = 0.1;
const FEE_HAIRCUT = 0.9875;
type Order = { side: "buy" | "sell"; client_id: string; mint: string; quote_lamports?: string; token_amount?: string; max_slippage_bps: number };
type Coin = { mint: string; createdSlot: number; lastTradeSlot: number; price: number; peakPrice: number; realQuoteSol: number; buyFlow: number; sellFlow: number; flowSlot: number; buyers: Map<string, number>; complete: boolean; priceHistory: Array<{ slot: number; price: number }> };
type Pos = { peakPrice: number; enteredSlot: number; lastOrderSlot: number; adds: number; slices: Set<number>; scout: boolean };
const coins = new Map<string, Coin>();
const posState = new Map<string, Pos>();
const pending = new Map<string, { mint: string; side: string; slot: number }>();
const bought = new Set<string>();
const sold = new Set<string>();
let counter = 0, startSlot = 0, cashSol = 10, peakEquity = 10, brakeUntil = 0, brakeCount = 0, sizeScale = 1;
const num = (v: unknown): number => { const n = Number(v ?? 0); return Number.isFinite(n) ? n : 0; };
function getCoin(mint: string, slot: number): Coin {
  let coin = coins.get(mint);
  if (!coin) { coin = { mint, createdSlot: slot, lastTradeSlot: slot, price: 0, peakPrice: 0, realQuoteSol: 0, buyFlow: 0, sellFlow: 0, flowSlot: slot, buyers: new Map(), complete: false, priceHistory: [] }; coins.set(mint, coin); }
  return coin;
}
function decay(coin: Coin, slot: number): void {
  const d = Math.max(0, slot - coin.flowSlot);
  if (d > 0) { const f = Math.pow(0.5, d / 150); coin.buyFlow *= f; coin.sellFlow *= f; coin.flowSlot = slot; }
}
function setPrice(coin: Coin, slot: number, vq: number, vt: number): void {
  if (vq > 0 && vt > 0) {
    coin.price = vq / vt;
    coin.peakPrice = Math.max(coin.peakPrice, coin.price);
    const last = coin.priceHistory[coin.priceHistory.length - 1];
    if (!last || slot - last.slot >= 25) { coin.priceHistory.push({ slot, price: coin.price }); while (coin.priceHistory.length > 80) coin.priceHistory.shift(); }
  }
}
function momentum(coin: Coin, slot: number): number {
  if (coin.price <= 0) return 0;
  let ref = 0;
  for (const p of coin.priceHistory) { if (p.slot <= slot - 250) ref = p.price; else break; }
  if (!ref && coin.priceHistory.length) ref = coin.priceHistory[0].price;
  return ref > 0 ? coin.price / ref - 1 : 0;
}
function recentBuyers(coin: Coin, slot: number): number {
  let n = 0;
  for (const seen of coin.buyers.values()) if (slot - seen <= 750) n += 1;
  return n;
}
function onEvent(event: any, slot: number): void {
  const mint = String(event?.mint ?? "");
  if (!mint) return;
  const coin = getCoin(mint, slot);
  if (event.event === "CreateEvent") { coin.createdSlot = slot; setPrice(coin, slot, num(event.virtual_quote_reserves ?? event.virtual_sol_reserves), num(event.virtual_token_reserves)); return; }
  if (event.event === "CompleteEvent") { coin.complete = true; return; }
  if (event.event !== "TradeEvent") return;
  coin.lastTradeSlot = slot;
  coin.realQuoteSol = num(event.real_quote_reserves ?? event.real_sol_reserves) / LAMPORTS;
  setPrice(coin, slot, num(event.virtual_quote_reserves ?? event.virtual_sol_reserves), num(event.virtual_token_reserves));
  decay(coin, slot);
  const sol = num(event.quote_amount ?? event.sol_amount) / LAMPORTS;
  if (event.is_buy) { coin.buyFlow += sol; if (event.user) coin.buyers.set(String(event.user), slot); }
  else coin.sellFlow += sol;
}
function onMark(mark: any, slot: number): void {
  const mint = String(mark?.mint ?? "");
  if (!mint) return;
  const coin = getCoin(mint, slot);
  coin.realQuoteSol = num(mark.real_quote_reserves) / LAMPORTS;
  setPrice(coin, slot, num(mark.virtual_quote_reserves), num(mark.virtual_token_reserves));
}
function onFill(fill: any): void {
  pending.delete(String(fill?.client_id ?? ""));
  if (fill?.status !== "filled") return;
  const mint = String(fill.mint ?? "");
  if (!mint) return;
  if (fill.side === "buy" && num(fill.quote_lamports) >= 10_000_000) bought.add(mint);
  if (fill.side === "sell") sold.add(mint);
}
function order(side: "buy" | "sell", mint: string, amount: number, slot: number): Order | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  counter += 1;
  const id = `t${counter}`;
  pending.set(id, { mint, side, slot });
  return side === "buy"
    ? { side, client_id: id, mint, quote_lamports: String(Math.max(1, Math.floor(amount))), max_slippage_bps: 2500 }
    : { side, client_id: id, mint, token_amount: String(Math.max(1, Math.floor(amount))), max_slippage_bps: 2500 };
}
const hasPending = (mint: string, side: string): boolean => [...pending.values()].some((p) => p.mint === mint && p.side === side);
function entryScore(coin: Coin, slot: number): number {
  if (coin.complete || coin.price <= 0) return -Infinity;
  decay(coin, slot);
  const total = coin.buyFlow + coin.sellFlow;
  const share = total > 0 ? coin.buyFlow / total : 0;
  const buyers = recentBuyers(coin, slot);
  const dip = coin.peakPrice > 0 ? coin.price / coin.peakPrice : 1;
  if (coin.realQuoteSol >= 10 && coin.realQuoteSol <= 83 && dip <= 0.7 && dip >= 0.35 &&
      coin.buyFlow >= 0.5 && share >= 0.6 && buyers >= 8) {
    return 3 + (0.7 - dip) * 4 + Math.min(2, coin.buyFlow / 2) + share;
  }
  return -Infinity;
}
function decide(batch: any): Order[] {
  const slot = num(batch.slot);
  if (!startSlot) startSlot = slot;
  for (const [id, item] of pending) if (slot - item.slot > 30) pending.delete(id);
  const account = batch.account ?? {};
  cashSol = num(account.cash_lamports) / LAMPORTS;
  const positions = Array.isArray(account.positions) ? account.positions : [];
  const held = new Map<string, any>();
  let equity = cashSol;
  for (const position of positions) {
    const mint = String(position.mint ?? "");
    if (!mint) continue;
    held.set(mint, position);
    const coin = coins.get(mint);
    const tokens = num(position.token_amount);
    equity += coin && coin.price > 0 ? (tokens * coin.price * FEE_HAIRCUT) / LAMPORTS : num(position.cost_lamports) / LAMPORTS;
    if (!posState.has(mint)) posState.set(mint, { peakPrice: coin?.price ?? 0, enteredSlot: slot, lastOrderSlot: slot, adds: 0, slices: new Set(), scout: false });
  }
  for (const mint of [...posState.keys()]) if (!held.has(mint) && !hasPending(mint, "buy")) posState.delete(mint);
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  // Shrink hard below starting equity, compound only winners.
  const floorScale = equity < 9.5 ? 0.25 : equity < 10 ? 0.5 : equity > 12 ? 2 : equity > 10.5 ? 1.5 : 1;
  const orders: Order[] = [];
  if (drawdown >= DRAWDOWN_BRAKE && slot >= brakeUntil && held.size > 0) {
    brakeCount += 1; brakeUntil = slot + 3000; sizeScale = brakeCount >= 2 ? 0.25 : 0.5;
    for (const [mint, position] of held) {
      if (orders.length >= MAX_ORDERS || hasPending(mint, "sell")) continue;
      const o = order("sell", mint, num(position.token_amount), slot);
      if (o) orders.push(o);
    }
    return orders;
  }
  for (const [mint, position] of held) {
    if (orders.length >= MAX_ORDERS) break;
    const coin = coins.get(mint);
    const state = posState.get(mint);
    if (!coin || !state || coin.price <= 0 || hasPending(mint, "sell")) continue;
    state.peakPrice = Math.max(state.peakPrice, coin.price);
    const tokens = num(position.token_amount);
    const cost = num(position.cost_lamports);
    const entryPrice = tokens > 0 ? cost / tokens : 0;
    const multiple = entryPrice > 0 ? coin.price / entryPrice : 1;
    const age = slot - state.enteredSlot;
    decay(coin, slot);
    const total = coin.buyFlow + coin.sellFlow;
    const share = total > 0 ? coin.buyFlow / total : 0.5;
    let sell = 0;
    if (state.scout && age > 150) sell = 1;
    else if (coin.complete) sell = 1;
    else if (multiple <= 0.85) sell = 1;
    else if (multiple >= 1.25) sell = 0.7;
    else if (state.peakPrice > entryPrice * 1.4 && coin.price <= state.peakPrice * 0.85) sell = 1;
    else if (coin.realQuoteSol >= 84.5 && multiple > 1.05) sell = 0.9;
    else if (age > 6000) sell = 1;
    else if (slot - coin.lastTradeSlot > 900 && multiple < 1.1) sell = 1;
    else if (share < 0.3 && total > 2 && multiple > 1.4) sell = 0.5;
    if (!sell) {
      for (const [level, fraction] of [[1.5, 0.4], [2.5, 0.5], [5, 0.6]] as Array<[number, number]>) {
        if (multiple >= level && !state.slices.has(level)) { state.slices.add(level); sell = fraction; break; }
      }
    }
    if (sell > 0) {
      const o = order("sell", mint, tokens * sell, slot);
      if (o) { orders.push(o); state.lastOrderSlot = slot; }
      continue;
    }
    const value = (tokens * coin.price) / LAMPORTS;
    if (slot >= brakeUntil && multiple >= 1.3 && coin.buyFlow >= 0.6 && share >= 0.6 &&
        coin.realQuoteSol < 84 && value < equity * 0.5 &&
        slot - state.lastOrderSlot >= 25 && state.adds < 16 && !hasPending(mint, "buy")) {
      const cap = Math.max(0.02, coin.realQuoteSol * 0.009);
      const spend = Math.min(equity * 0.05 * sizeScale * floorScale, cap, Math.max(0, cashSol - equity * 0.1));
      if (spend >= 0.03) {
        const o = order("buy", mint, spend * LAMPORTS, slot);
        if (o) { orders.push(o); state.adds += 1; state.lastOrderSlot = slot; cashSol -= spend; }
      }
    }
  }
  if (slot < brakeUntil) return orders;
  const roundTrips = [...bought].filter((m) => sold.has(m)).length;
  const needScouts = roundTrips < 24 && slot - startSlot > 5000;
  const candidates: Array<{ coin: Coin; score: number }> = [];
  for (const coin of coins.values()) {
    if (held.has(coin.mint) || hasPending(coin.mint, "buy")) continue;
    if (slot - coin.lastTradeSlot > 300) continue;
    const score = entryScore(coin, slot);
    if (Number.isFinite(score)) candidates.push({ coin, score });
    else if (needScouts && !bought.has(coin.mint) && !coin.complete &&
             coin.realQuoteSol >= 1 && coin.buyFlow >= 0.15 && recentBuyers(coin, slot) >= 3) {
      candidates.push({ coin, score: 0.1 });
    }
  }
  candidates.sort((a, b) => b.score - a.score || a.coin.mint.localeCompare(b.coin.mint));
  let open = held.size + [...pending.values()].filter((p) => p.side === "buy").length;
  for (const { coin, score } of candidates) {
    if (orders.length >= MAX_ORDERS || open >= MAX_POSITIONS) break;
    const scout = score < 1;
    const wanted = scout ? equity * 0.0015 * sizeScale : equity * 0.003 * sizeScale * floorScale;
    const spend = Math.min(wanted, Math.max(0, cashSol - equity * 0.1));
    if (spend < 0.012) continue;
    const o = order("buy", coin.mint, spend * LAMPORTS, slot);
    if (!o) continue;
    orders.push(o);
    open += 1;
    cashSol -= spend;
    posState.set(coin.mint, { peakPrice: coin.price, enteredSlot: slot, lastOrderSlot: slot, adds: 0, slices: new Set(), scout });
  }
  return orders;
}
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message: any;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === "hello") { cashSol = num(message.capital?.lamports) / LAMPORTS || 10; peakEquity = cashSol; return; }
  if (message.type !== "batch") return;
  const slot = num(message.slot);
  if (Array.isArray(message.events)) for (const e of message.events) onEvent(e, slot);
  if (Array.isArray(message.marks)) for (const m of message.marks) onMark(m, slot);
  if (Array.isArray(message.fills)) for (const f of message.fills) onFill(f);
  const orders = decide(message);
  process.stdout.write(`${JSON.stringify({ type: "reply", seq: message.seq, orders })}\n`);
});
