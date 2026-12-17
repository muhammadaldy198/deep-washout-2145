// Dense small-order schedule across all seven symbols with a
// deep-washout rider: every bar, top up the most oversold names
// in small clips toward equal weight, trim names up 8% from
// entry, hard 9% drawdown brake far under the guardrail.
// Hundreds of small orders, never one big chase.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const P = {
  drop: 0.005, lookback: 24, hold: 72, take: 0.08, stop: -0.12,
  slots: 7, brake: 0.09, standDownBars: 10, slip: 10000,
  clipBps: 900,
};

const closes = new Map<string, number[]>();
const entry = new Map<string, { price: number; bar: number }>();
let peakEquity = 0;
let standDownUntil = -1;

await runBars({
  onBatch(state: BarsState, batch) {
    for (const { symbol } of state.hello.symbols) {
      const c = closes.get(symbol) ?? [];
      const close = state.close(symbol);
      c.push(close === null ? (c[c.length - 1] ?? 0) : Number(close));
      closes.set(symbol, c);
      if (state.positions.has(symbol) && !entry.has(symbol) && close !== null) {
        entry.set(symbol, { price: Number(close), bar: batch.seq });
      }
      if (!state.positions.has(symbol)) entry.delete(symbol);
    }
    const equity = Number(state.equity);
    if (equity > peakEquity) peakEquity = equity;
    const orders: OrderInput[] = [];

    if (peakEquity > 0 && equity < peakEquity * (1 - P.brake)) {
      standDownUntil = batch.seq + P.standDownBars;
      peakEquity = equity;
      for (const [symbol, p] of state.positions) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: P.slip });
      }
      return orders.slice(0, 16);
    }

    let exiting = 0;
    for (const [symbol, p] of state.positions) {
      const e = entry.get(symbol);
      const c = closes.get(symbol)!;
      const now = c[c.length - 1];
      if (!e || !now) continue;
      const r = now / e.price - 1;
      if (batch.seq - e.bar >= P.hold || r >= P.take || r <= P.stop) {
        orders.push({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: P.slip });
        exiting++;
      }
    }
    if (batch.seq <= standDownUntil) return orders.slice(0, 16);

    if (batch.seq >= P.lookback) {
      const cands = state.hello.symbols
        .map(({ symbol }) => {
          const c = closes.get(symbol)!;
          const now = c[c.length - 1];
          const then = c[c.length - 1 - P.lookback];
          return { symbol, r: now && then ? now / then - 1 : 0 };
        })
        .filter((x) => x.r <= -P.drop)
        .sort((a, b) => a.r - b.r)
        .slice(0, P.slots);
      const clip = (BigInt(P.clipBps) * state.equity) / BPS;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let cash = state.cash;
      for (const { symbol } of cands) {
        const notional = clip < cash ? clip : cash;
        if (notional < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: P.slip });
        cash -= notional;
      }
    }
    return orders.slice(0, 16);
  },
});
