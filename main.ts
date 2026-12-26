// Calm Momentum: cross-sectional momentum with a volatility penalty.
// Every 12 bars rank the universe by a blend of 6/12/24/48-bar log returns
// minus half the 24-bar return volatility, hold the top two with a positive
// score, and sit in cash when nothing trends. Long only, deterministic.
import { BPS, runBars, type BarsState, type BuyInput, type OrderInput } from './vendor/makefun-bars.ts';

const REBALANCE = 12;
const HOLD = 2;
const history = new Map<string, number[]>();
let nextRebalance = 48;
let entering: string[] | null = null;

function score(closes: number[]): number | null {
  const n = closes.length;
  if (n < 49) return null;
  const now = closes[n - 1];
  if (!(now > 0)) return null;
  let mom = 0;
  const spans: [number, number][] = [[6, 0.2], [12, 0.3], [24, 0.3], [48, 0.2]];
  for (const [span, weight] of spans) {
    const then = closes[n - 1 - span];
    if (!(then > 0)) return null;
    mom += weight * Math.log(now / then);
  }
  let mean = 0;
  const rets: number[] = [];
  for (let i = n - 24; i < n; i++) {
    const r = Math.log(closes[i] / closes[i - 1]);
    rets.push(r); mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  const vol = Math.sqrt(varSum / rets.length) * Math.sqrt(24);
  return mom - 0.5 * vol;
}

function target(state: BarsState): string[] {
  const ranked: { symbol: string; s: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const s = score(history.get(symbol) ?? []);
    if (s !== null && s > 0) ranked.push({ symbol, s });
  }
  ranked.sort((a, b) => b.s - a.s);
  return ranked.slice(0, HOLD).map((x) => x.symbol);
}

function buys(state: BarsState, symbols: readonly string[]): BuyInput[] {
  const { caps, fees } = state.hello;
  const room = HOLD - state.positions.size;
  const coming = symbols.filter((s) => !state.positions.has(s) && state.close(s) !== null).slice(0, room > 0 ? room : 0);
  if (coming.length === 0) return [];
  // Keep a 2% cash buffer; cap each buy by max weight.
  const spendable = (state.cash * 98n) / 100n;
  const even = spendable / BigInt(coming.length);
  const byWeight = (BigInt(caps.max_weight_bps) * state.equity) / BPS;
  const slice = even < byWeight ? even : byWeight;
  if (slice === 0n || slice < BigInt(fees.min_notional_quote_units)) return [];
  return coming.map((symbol) => ({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: 300 }));
}

await runBars({
  onHello(state) { nextRebalance = Math.max(48, state.warmupBars); },
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const closes = history.get(symbol) ?? [];
      const c = state.close(symbol);
      const sym = state.symbols.get(symbol)!;
      closes.push(c === null ? (closes[closes.length - 1] ?? 0) : Number(c) / 10 ** sym.price_scale);
      history.set(symbol, closes);
    }
    if (state.warmingUp) return [];
    if (entering !== null) {
      const orders = buys(state, entering);
      entering = null;
      return orders;
    }
    if (batch.seq < nextRebalance) return [];
    nextRebalance = batch.seq + REBALANCE;
    const want = target(state);
    const sells: OrderInput[] = [...state.positions]
      .filter(([symbol]) => !want.includes(symbol))
      .map(([symbol, p]) => ({ side: 'sell', symbol, qty: p.qty, max_slippage_bps: 300 }));
    if (sells.length === 0) return buys(state, want);
    entering = want;
    return sells;
  },
});
