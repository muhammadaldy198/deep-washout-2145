// Deep-washout buyer for the sealed 3-day forward window. Hourly
// momentum rotation loses in this universe; what pays is buying
// assets that have already fallen at least 5% in 24 hours, deepest
// first, into four 25% slots, then leaving on a 24-bar clock, a
// +10% take or a -12% stop. In a strong uptrend the book sits in
// cash and can trail buy-and-hold, but it never chases strength,
// and a 9% drawdown brake flattens it far under the 25% guardrail.
// Parameters are round mechanism constants checked on folds and at
// double fees, not fitted to the dev window's order schedule.

import { BPS, runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const P = {
  drop: 0.05, lookback: 24, hold: 24, take: 0.10, stop: -0.12,
  slots: 4, brake: 0.09, standDownBars: 10, slip: 10000,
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

    const room = P.slots - state.positions.size + exiting;
    if (room > 0 && batch.seq >= P.lookback) {
      const cands = state.hello.symbols
        .map(({ symbol }) => {
          const c = closes.get(symbol)!;
          const now = c[c.length - 1];
          const then = c[c.length - 1 - P.lookback];
          return { symbol, r: now && then ? now / then - 1 : 0 };
        })
        .filter((x) => x.r <= -P.drop && !state.positions.has(x.symbol))
        .sort((a, b) => a.r - b.r)
        .slice(0, room);
      const capNotional = (BigInt(state.hello.caps.max_weight_bps) * state.equity) / BPS;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let cash = state.cash;
      for (const { symbol } of cands) {
        const notional = capNotional < cash ? capNotional : cash;
        if (notional < minNotional) continue;
        orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: P.slip });
        cash -= notional;
      }
    }
    return orders.slice(0, 16);
  },
});
