// cbBTC scalp-race bot (make.fun btc-race-4h-20261201-1000).
//
// Strategy, in plain language:
//   * Core: buy everything on the first bar and stay long. Bitcoin's 1-minute
//     bars on this pool are close to a random walk with a small upward drift,
//     and every round trip costs ~15-20 bps in fee, slippage and pool impact,
//     so short-horizon timing loses money. The core simply harvests the drift.
//   * Fade trims: when the price runs up 70 bps in 5 bars, sell a $105 slice
//     of the core; buy it back when the price pulls back 16 bps or after
//     5 bars. Sharp 5-bar runs fade a little over the next few bars, so the
//     round trip is nearly free and it manufactures the trades the race
//     requires (at least 20 on the 4-hour window).
//   * Dip buys: when the price drops 50 bps in 5 bars, spend $105 of free
//     cash (freed by trim sells) on the dip; sell it back once the price
//     recovers 20 bps, or after 30 bars. Sharp 5-bar drops bounce a little.
//   * Idle fallback: if no trade has happened for 15 bars, force a trim
//     sell anyway, so the bot still clears 20 trades on a quiet race window
//     (a dead market still yields ~27 trades per 240 bars).
//   * Crash stop: if equity falls 10% below its peak, sell everything and
//     stand aside; re-enter once the price recovers 100 bps above the
//     stop-out close. This only guards the 25% drawdown limit; it never
//     fired on the dev window (max drawdown there was 3.5%).
//
// Everything is deterministic: every decision is an exact integer function
// of the bars seen so far and the account the harness reports. No wall
// clock, no randomness, no environment, no network. All thresholds are
// compared with bigint arithmetic, so two runs on the same bars produce
// byte-identical orders.
//
// Money is integer micro-USDC (1 USDC = 1,000,000). Prices are the raw
// integers at price_scale 5; quantities are raw integers at qty_scale 8.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// --- tuned parameters (see README.md for how they were chosen) ---
const SELL_R5_BPS = 70n; // sell a trim after a 5-bar run above this, in bps
const BUYBACK_BPS = 16n; // buy a trim back once price fell this far below its sell price
const BUYBACK_MAX_BARS = 5; // ... or after this many bars, whichever first
const MAX_TRIMS = 2; // concurrent trims out at once
const DIP_R5_BPS = -50n; // buy a dip lot after a 5-bar drop below this, in bps
const DIP_TP_BPS = 20n; // sell a dip lot once price recovered this far above its entry
const DIP_MAX_HOLD = 30; // ... or after this many bars
const MAX_DIPS = 1; // concurrent dip lots
const TRIM_USDC = 105_000_000n; // target size of a trim / dip lot, in micro-USDC
const MIN_NOTIONAL = 100_000_000n; // the harness's minimum buy / partial sell
const FALLBACK_BARS = 15; // force a trim sell if no trade for this many bars
const MAX_SLIPPAGE_BPS = 300; // 3%: far above any 1-minute move + impact seen
const STOP_NUM = 9n; // crash stop: equity below 9/10 of its peak ...
const STOP_DEN = 10n;
const STOP_REENTRY_BPS = 100n; // ... re-enter 100 bps above the stop-out close

const SYMBOL = 'CBBTC';

/** Floor division for bigints (matches Python's //, unlike JS truncation). */
function divFloor(a: bigint, b: bigint): bigint {
  const q = a / b;
  return a % b !== 0n && ((a < 0n) !== (b < 0n)) ? q - 1n : q;
}

interface Trim {
  id: string;
  price: bigint; // close the trim was sold at
  k: number; // bar index of the sale
  qty: bigint; // quantity sold
  buyingBack: boolean; // a buyback order for it is in flight
}

interface Dip {
  id: string;
  price: bigint; // close the dip was bought at
  k: number; // bar index of the purchase
  selling: boolean; // a sell order for it is in flight
}

interface Pending {
  kind: 'core' | 'trim-sell' | 'trim-buy' | 'dip-buy' | 'dip-sell' | 'stop';
  trim?: Trim;
  dip?: Dip;
}

const closes: bigint[] = [];
const trims: Trim[] = [];
const dips: Dip[] = [];
const pending = new Map<string, Pending>();
let bought = false;
let stoppedOut = false;
let stopPrice = 0n;
let peakEquity = 0n;
let lastTradeK = -1_000_000_000;
let nextId = 1;

function newId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

/** 5-bar return in bps, floored, from the closes history. */
function r5(k: number): bigint {
  const c = closes[k];
  const c5 = closes[k - 5];
  return divFloor((c - c5) * 10_000n, c5);
}

/** Quantity worth ~TRIM_USDC * 1.1 at price `c`, from a position of `qty`. */
function trimQty(qty: bigint, c: bigint): bigint {
  const val = (qty * c * 1_000_000n) / 10n ** 13n;
  if (val <= TRIM_USDC * 2n) return 0n;
  const target = (TRIM_USDC * 11n) / 10n;
  return (target * qty) / val;
}

function valueOf(qty: bigint, c: bigint): bigint {
  return (qty * c * 1_000_000n) / 10n ** 13n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // 1. Reconcile the fills of the orders decided on the previous batch.
    //    Nothing is treated as done until the harness says it filled.
    for (const f of batch.fills) {
      const p = pending.get(f.client_id);
      if (p === undefined) continue;
      pending.delete(f.client_id);
      if (f.status !== 'filled') {
        if (p.trim !== undefined) p.trim.buyingBack = false;
        if (p.dip !== undefined) p.dip.selling = false;
        continue;
      }
      if (p.kind === 'core') bought = true;
      if (p.kind === 'trim-sell' && p.trim !== undefined) trims.push(p.trim);
      if (p.kind === 'trim-buy' && p.trim !== undefined) {
        const i = trims.indexOf(p.trim);
        if (i >= 0) trims.splice(i, 1);
      }
      if (p.kind === 'dip-buy' && p.dip !== undefined) dips.push(p.dip);
      if (p.kind === 'dip-sell' && p.dip !== undefined) {
        const i = dips.indexOf(p.dip);
        if (i >= 0) dips.splice(i, 1);
      }
      if (p.kind === 'stop') {
        stoppedOut = true;
        trims.length = 0;
        dips.length = 0;
      }
    }

    // 2. Record this batch's bar (a batch may carry no bar for our symbol).
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar !== undefined) closes.push(BigInt(bar.c));
    const k = closes.length - 1; // index of the latest close (-1: no bar yet)
    if (state.warmingUp || k < 0) return [];

    const c = closes[k];
    const qty = state.positions.get(SYMBOL)?.qty ?? 0n;
    let cash = state.cash;
    if (state.equity > peakEquity) peakEquity = state.equity;

    // 3. Core: buy everything on the first bar, hold to the end.
    if (qty === 0n && !bought) {
      const size = state.equity < cash ? state.equity : cash;
      if (size >= MIN_NOTIONAL) {
        const id = newId('c');
        pending.set(id, { kind: 'core' });
        lastTradeK = k;
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
      }
      return [];
    }
    if (qty === 0n) {
      // Stopped out: re-enter once the price recovered above the stop-out close.
      if (stoppedOut && c * 10_000n >= stopPrice * (10_000n + STOP_REENTRY_BPS)) {
        const size = state.equity < cash ? state.equity : cash;
        if (size >= MIN_NOTIONAL) {
          const id = newId('c');
          pending.set(id, { kind: 'core' });
          stoppedOut = false;
          bought = true;
          lastTradeK = k;
          peakEquity = state.equity;
          return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: size, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
        }
      }
      return [];
    }

    // The sleeve logic needs 5 closes of history.
    if (k < 5) return [];
    const r = r5(k);
    const orders: OrderInput[] = [];
    let held = qty;

    // 4. Crash stop: equity 10% below its peak -> sell everything, stand aside.
    //    (Sleeve records are cleared when the fill arrives, in step 1.)
    if (state.equity * STOP_DEN < peakEquity * STOP_NUM) {
      const id = newId('x');
      pending.set(id, { kind: 'stop' });
      stopPrice = c;
      lastTradeK = k;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id }];
    }

    // 5. Sell dip lots on recovery / strength / timeout.
    for (const d of [...dips]) {
      if (d.selling) continue;
      if (c * 10_000n >= d.price * (10_000n + DIP_TP_BPS) || r > SELL_R5_BPS || k - d.k >= DIP_MAX_HOLD) {
        const q = trimQty(held, c);
        if (q > 0n && valueOf(q, c) >= MIN_NOTIONAL) {
          const id = newId('e');
          pending.set(id, { kind: 'dip-sell', dip: d });
          d.selling = true;
          orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          lastTradeK = k;
          held -= q;
        }
      }
    }

    // 6. Buy back due trims (restore at least the sold qty's value, min $105).
    for (const t of [...trims]) {
      if (t.buyingBack) continue;
      if (c * 10_000n <= t.price * (10_000n - BUYBACK_BPS) || k - t.k >= BUYBACK_MAX_BARS) {
        const need = valueOf(t.qty, c);
        const amount = need > TRIM_USDC ? need : TRIM_USDC;
        if (cash >= amount) {
          const id = newId('u');
          pending.set(id, { kind: 'trim-buy', trim: t });
          t.buyingBack = true;
          orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
          cash -= amount;
          lastTradeK = k;
        }
      }
    }

    // 7. Buy dip lots with free cash (one per bar).
    if (dips.length < MAX_DIPS && r < DIP_R5_BPS && cash >= TRIM_USDC) {
      const id = newId('d');
      const dip: Dip = { id, price: c, k, selling: false };
      pending.set(id, { kind: 'dip-buy', dip });
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: TRIM_USDC, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
      cash -= TRIM_USDC;
      lastTradeK = k;
    }

    // 8. Sell a trim on strength, or on idle fallback.
    const idle = k - lastTradeK >= FALLBACK_BARS;
    if (trims.length + [...pending.values()].filter((p) => p.kind === 'trim-sell').length < MAX_TRIMS && (r > SELL_R5_BPS || idle)) {
      const q = trimQty(held, c);
      if (q > 0n && valueOf(q, c) >= MIN_NOTIONAL) {
        const id = newId('t');
        const trim: Trim = { id, price: c, k, qty: q, buyingBack: false };
        pending.set(id, { kind: 'trim-sell', trim });
        orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
        lastTradeK = k;
      }
    }

    return orders;
  },
});
