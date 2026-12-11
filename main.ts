import { runBot, LAMPORTS_PER_SOL as SOL } from './vendor/makefun-bot.ts';
import type { BotState, Batch, Curve, Holding, OrderInput } from './vendor/makefun-bot.ts';

const BUY_SLIP = 1500;
const SELL_SLIP = 10000;
type TapeRow = { slot: number; is_buy: boolean; sol_amount: bigint; user: string | null; price: number };
const TAPE = new Map<string, TapeRow[]>();
const PEAK = new Map<string, bigint>();
const LAST_BUY = new Map<string, number>();
const ENTRY_SLOT = new Map<string, number>();
const ADDS = new Map<string, number>();
const EXIT_SLOT = new Map<string, number>();
const ENTRY_COUNT = new Map<string, number>();
const FILLED_MINTS = new Set<string>();
const MOMENTUM_MINTS = new Set<string>();
let LAST_MOMENTUM_ENTRY_SLOT = -Infinity;
let PROBE_MINT: string | null = null;
let FIRST_BLOCK_TIME: number | null = null;
let LATEST_BLOCK_TIME: number | null = null;

function price(e: { virtual_token_reserves: string }): number {
  const vt = BigInt(e.virtual_token_reserves);
  return vt > 0n ? Number(BigInt((e as any).virtual_quote_reserves)) / Number(vt) : 0;
}
function net(rows: TapeRow[]): bigint {
  return rows.reduce((sum, r) => sum + (r.is_buy ? r.sol_amount : -r.sol_amount), 0n);
}
function pending(state: BotState, mint: string, side?: 'buy' | 'sell') {
  return [...state.pending.values()].filter(p => p.order.mint === mint && (side === undefined || p.order.side === side));
}
function value(state: BotState, mint: string, holding: Holding): bigint {
  const c = state.curves.get(mint);
  if (!c || c.virtual_token_reserves <= 0n || c.virtual_quote_reserves <= 0n) return 0n;
  const gross = holding.token_amount * c.virtual_quote_reserves / (c.virtual_token_reserves + holding.token_amount);
  const afterFee = gross * 9875n / 10000n - state.txFeeLamports();
  return afterFee > 0n ? afterFee : 0n;
}
function order(side: 'buy' | 'sell', mint: string, amount: bigint): OrderInput {
  return side === 'buy'
    ? { side, mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP }
    : { side, mint, token_amount: amount, max_slippage_bps: SELL_SLIP };
}
function setBlockTime(bt: number | null): void {
  if (bt !== null && Number.isFinite(bt)) {
    if (FIRST_BLOCK_TIME === null) FIRST_BLOCK_TIME = bt;
    LATEST_BLOCK_TIME = bt;
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = state.slot;
  setBlockTime((batch as any).block_time ?? null);
  const orders: OrderInput[] = [];
  for (const e of batch.events) {
    setBlockTime(e.block_time);
    if (e.event === 'TradeEvent') {
      const mint = e.mint;
      const rows = TAPE.get(mint) ?? [];
      rows.push({ slot: Number(e.slot ?? slot), is_buy: Boolean(e.is_buy), sol_amount: BigInt(e.sol_amount), user: e.user ?? null, price: price(e) });
      TAPE.set(mint, rows);
    }
  }
  for (const rows of TAPE.values()) while (rows.length && rows[0].slot < slot - 31) rows.shift();

  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') FILLED_MINTS.add(f.mint);
    if (f.side === 'sell' && f.status === 'filled' && f.mint === PROBE_MINT) PROBE_MINT = null;
  }
  for (const mint of [...PEAK.keys()]) {
    if (!state.positions.has(mint) && pending(state, mint).length === 0) {
      PEAK.delete(mint); LAST_BUY.delete(mint); ENTRY_SLOT.delete(mint); ADDS.delete(mint);
      if (mint === PROBE_MINT) PROBE_MINT = null;
    }
  }

  for (const [mint, holding] of state.positions) {
    if (orders.length >= 16) break;
    const c = state.curves.get(mint);
    if (!c) continue;
    const v = value(state, mint, holding), cost = holding.cost_lamports;
    const peak = PEAK.get(mint) !== undefined && PEAK.get(mint)! > v ? PEAK.get(mint)! : v;
    PEAK.set(mint, peak);
    const rows = TAPE.get(mint) ?? [];
    const flow15 = net(rows.filter(r => r.slot >= slot - 14));
    const entry = ENTRY_SLOT.get(mint) ?? slot;
    const exitNow = v < cost * 85n / 100n ||
      (peak >= cost * 130n / 100n && v < peak * 70n / 100n) ||
      (slot - entry >= 1800 && v < cost * 120n / 100n) ||
      (flow15 < -2n * SOL && v < cost);
    if (exitNow && pending(state, mint, 'sell').length === 0) {
      orders.push(order('sell', mint, holding.token_amount)); EXIT_SLOT.set(mint, slot);
      if (mint === PROBE_MINT) PROBE_MINT = null;
    }
  }

  for (const [mint, c] of state.curves) {
    if (orders.length >= 16) break;
    if (c.complete || c.created_slot === null || slot - c.created_slot < 800) continue;
    const rows = TAPE.get(mint) ?? [];
    const window = rows.filter(r => slot - 29 <= r.slot && r.slot <= slot);
    if (!window.length) continue;
    const pos = state.positions.get(mint), buysPending = pending(state, mint, 'buy'), sellsPending = pending(state, mint, 'sell');
    if (sellsPending.length) continue;
    const heldCost = pos?.cost_lamports ?? 0n;
    let amount: bigint;
    if (pos) {
      if (!MOMENTUM_MINTS.has(mint)) continue;
      const v = value(state, mint, pos);
      const exposure = [...state.positions.values()].reduce((s, p) => s + p.cost_lamports, 0n);
      const flow = net(window), now = window[window.length - 1].price;
      if (heldCost + 15n * SOL / 100n > 80n * SOL / 100n || exposure + 15n * SOL / 100n > 2n * SOL ||
          (ADDS.get(mint) ?? 0) >= 3 || (LAST_BUY.get(mint) ?? 0) <= 0 || now < (LAST_BUY.get(mint) ?? 0) * 1.05 ||
          v < heldCost * 110n / 100n || flow < 2n * SOL || buysPending.length) continue;
      amount = 15n * SOL / 100n;
    } else {
      const exposure = [...state.positions.values()].reduce((s, p) => s + p.cost_lamports, 0n);
      if (buysPending.length || MOMENTUM_MINTS.has(mint) || slot - LAST_MOMENTUM_ENTRY_SLOT < 200) continue;
      if (state.committedPositionCount() >= 5 || exposure + 5n * SOL / 100n > 2n * SOL || FILLED_MINTS.has(mint)) continue;
      amount = 5n * SOL / 100n;
      if ([...MOMENTUM_MINTS].filter(m => state.positions.has(m)).length >= 3) continue;
      const b = window.filter(r => r.is_buy), users = new Set(b.filter(r => r.user !== null).map(r => r.user));
      const sells = window.filter(r => !r.is_buy);
      const buyTotal = b.reduce((s, r) => s + r.sol_amount, 0n);
      const sellTotal = sells.reduce((s, r) => s + r.sol_amount, 0n);
      const start = window[0].price, now = window[window.length - 1].price;
      const userMax = [...users].reduce((max, u) => {
        const total = b.filter(r => r.user === u).reduce((s, r) => s + r.sol_amount, 0n);
        return total > max ? total : max;
      }, 0n);
      if (c.real_quote_reserves < 5n * SOL || c.real_quote_reserves > 60n * SOL || net(window) < 5n * SOL || b.length < 6 || users.size < 10 ||
          buyTotal < 3n * sellTotal || start <= 0 || now / start < 1.08 || now / start > 1.60 ||
          (buyTotal > 0n && Number(userMax) > .35 * Number(buyTotal))) continue;
    }
    const free = state.freeCashLamports() - state.txFeeLamports();
    amount = [amount, state.maxBuyLamports(mint), free > 0n ? free : 0n].reduce((a, b) => a < b ? a : b);
    if (amount < SOL / 100n) continue;
    orders.push(order('buy', mint, amount));
    LAST_BUY.set(mint, window[window.length - 1].price); if (!ENTRY_SLOT.has(mint)) ENTRY_SLOT.set(mint, slot);
    ADDS.set(mint, (ADDS.get(mint) ?? 0) + (pos ? 1 : 0));
    if (!pos) {
      ENTRY_COUNT.set(mint, 1); MOMENTUM_MINTS.add(mint); LAST_MOMENTUM_ENTRY_SLOT = slot; PEAK.set(mint, 0n);
    }
  }

  if (PROBE_MINT === null && orders.length < 16 && state.committedPositionCount() < 5 && FIRST_BLOCK_TIME !== null && LATEST_BLOCK_TIME !== null) {
    const elapsed = Math.max(0, LATEST_BLOCK_TIME - FIRST_BLOCK_TIME), target = Math.min(24, Math.floor(24 * elapsed / 18000));
    if (FILLED_MINTS.size < target) for (const [mint, c] of state.curves) {
      if (orders.length >= 16) break;
      if (state.positions.has(mint) || pending(state, mint).length || c.complete || c.real_quote_reserves < 15n * SOL || FILLED_MINTS.has(mint)) continue;
      const free = state.freeCashLamports() - state.txFeeLamports();
      const amt = [11n * SOL / 1000n, state.maxBuyLamports(mint), free > 0n ? free : 0n].reduce((a, b) => a < b ? a : b);
      if (amt >= SOL / 100n) { orders.push(order('buy', mint, amt)); PROBE_MINT = mint; ENTRY_SLOT.set(mint, slot); PEAK.set(mint, 0n); break; }
    }
  }
  if (PROBE_MINT !== null && state.positions.has(PROBE_MINT) && !pending(state, PROBE_MINT, 'sell').length && orders.length < 16) {
    orders.push(order('sell', PROBE_MINT, state.positions.get(PROBE_MINT)!.token_amount));
  }
  return orders;
}

await runBot({ onBatch });
