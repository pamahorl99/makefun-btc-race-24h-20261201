// BandTrader-24h — a stay-invested mean-reversion band bot for the 24-hour BTC race.
//
// Idea (from offline research on this race's dev window): 1-minute BTC bars carry
// almost no tradeable directional alpha — the lag-1 edge is a few bps against ~15 bps
// of round-trip cost at this size, and trend-following loses after fees. What does work
// is to stay long (capturing the drift), trade a small mean-reversion band around a
// short moving mean for turnover, and never let the position sit in cash for long.
// This bot therefore:
//
//   1. Enters in 10 equal $100 slices, one per bar, until fully invested.
//   2. Watches the deviation of the close from the 20-bar mean of closes, in bps.
//   3. Sells one ~$100 slice when the close is >= 10 bps above the mean, while the cash
//      raised from band sells is under the $300 cap.
//   4. Buys a $100 slice back when the close is <= 15 bps below the mean (only spending
//      cash that came from band sells), or after a 12-bar timer since the last sell,
//      whichever comes first — the timer restores exposure so the bot is not left in
//      cash through a rally.
//   5. A pace rule keeps trading alive in flat or falling windows: if nothing has traded
//      for 15 bars, force one small trade, alternating sell/buy, and never let a pace
//      sell take the position under $300 of value. (This race only requires >= 1 trade
//      and max drawdown <= 25%, so the pace rule is insurance for activity, not a quota.)
//   6. Has no trend exit: exits tested on the dev window destroyed PnL via whipsaw.
//
// Research on this race's own dev window (1,440 bars ending at the 18:00 UTC opening):
// buy-and-hold +$25.26 (1 trade); these locked parameters +$12.47 over 199 trades with
// max drawdown 0.016, and rolling 240-bar windows average +$1.53 with 57% positive —
// comfortably through the dev gate (net PnL > $0) with a low drawdown.
//
// All arithmetic is integer (BigInt) and mirrors the research backtester exactly:
// mean = sum of the last W closes // W, deviation bps uses floor division (Python-style,
// including for negative numerators), and a sell slice is sized slice * 10^7 // close + 1
// so its value at the decision close is always >= the slice — never under the $100
// minimum notional the engine checks at decision time. No clock, no randomness: the
// two grading runs produce identical action logs.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// ---- parameters (locked from the research sweep on this race's dev window) ----
const W = 20; // mean window, bars
const U_BPS = 10n; // sell when close >= mean + 10 bps
const L_BPS = 15n; // buy back when close <= mean - 15 bps
const SLICE = 100_000_000n; // $100 in USDC micro units (quote_scale 6)
const ENTRY_SLICES = 10; // entry ladder length
const CASH_CAP = 300_000_000n; // max cash held from band sells
const MAX_WAIT = 12; // bars after a sell before the timer rebuy fires
const PACE = 15; // bars without a trade before the pace rule forces one
const PACE_FLOOR = 300_000_000n; // a pace sell must leave at least $300 of position value
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 100_000_000n; // engine minimum, checked against the decision close
const NEVER = -1_000_000_000; // "no such bar yet" sentinel for the last-* trackers

// Floor division for a possibly negative numerator and a positive denominator.
// BigInt `/` truncates toward zero; the research model (Python) floors, and the two
// differ by one on negative non-multiples — enough to flip a borderline band decision.
function floorDiv(a: bigint, b: bigint): bigint {
  return a >= 0n ? a / b : -((-a + b - 1n) / b);
}

// ---- bot state ----
const closes: bigint[] = []; // every close seen, in order (warm-up bars included)
let symbol: string | null = null; // the universe's (single) symbol, from its first bar
let valueDiv = 10_000_000n; // 10^(qty_scale + price_scale - quote_scale): qty*price/div = value
let soldCash = 0n; // cash currently held that came from band sells
let lastSellBar = NEVER;
let lastBuyBar = NEVER;
let lastTradeBar = NEVER;
let entryDone = 0;
let paceSellNext = true; // the pace rule alternates: sell a slice, then buy it back

// Value of `qty` at `price`, truncated — the harness's barsValue in this universe's scales.
function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / valueDiv;
}

// The quantity of one sell slice at close `c`: sized a hair over the slice's worth so
// valueAt(q, c) >= SLICE always holds at the decision close.
function sliceQty(c: bigint): bigint {
  return (SLICE * 10_000_000n) / c + 1n;
}

function buy(state: BarsState): BuyInput {
  return { side: 'buy', symbol: symbol!, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sell(qty: bigint): SellInput {
  return { side: 'sell', symbol: symbol!, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onHello(state) {
    const s = state.hello.symbols[0]!;
    valueDiv = 10n ** BigInt(s.qty_scale + s.price_scale - state.hello.capital.quote_scale);
  },

  onBatch(state, batch) {
    // Trade only on a fresh bar of our symbol; a batch without one changes nothing.
    const bar = batch.bars.find((b) => symbol === null || b.symbol === symbol);
    if (bar === undefined) return [];
    if (symbol === null) symbol = bar.symbol;
    const c = BigInt(bar.c);
    closes.push(c);
    const i = closes.length - 1;

    // Warm-up batches build the mean's history, but every order decided on one is
    // rejected (warmup) — and, worse, would corrupt the entry ladder's bookkeeping.
    if (state.warmingUp) return [];

    const pos = state.positions.get(symbol);
    const qty = pos?.qty ?? 0n;
    const cash = state.cash;

    // 1) Entry ladder: one slice per bar until fully invested.
    if (entryDone < ENTRY_SLICES && cash >= SLICE) {
      entryDone += 1;
      lastBuyBar = i;
      lastTradeBar = i;
      return [buy(state)];
    }

    // The band needs a full window of closes behind the current bar.
    if (i < W) return [];
    let sum = 0n;
    for (let k = i - W + 1; k <= i; k++) sum += closes[k]!;
    const mean = sum / BigInt(W);
    const dev = floorDiv((c - mean) * 10_000n, mean);

    // 2) Band sell: price stretched above the mean, sell-cash still under the cap.
    if (dev >= U_BPS && qty > 0n && soldCash < CASH_CAP) {
      let q = sliceQty(c);
      if (q > qty) q = qty;
      if (valueAt(q, c) >= MIN_NOTIONAL) {
        soldCash += valueAt(q, c);
        lastSellBar = i;
        lastTradeBar = i;
        return [sell(q)];
      }
    }

    // 3) Band buy-back: price dipped below the mean and we hold sell-cash to spend.
    if (dev <= -L_BPS && cash >= SLICE && soldCash > 0n) {
      soldCash -= SLICE;
      lastBuyBar = i;
      lastTradeBar = i;
      return [buy(state)];
    }

    // 4) Timer rebuy: sell-cash has sat idle for MAX_WAIT bars — restore exposure.
    if (soldCash > 0n && i - lastSellBar >= MAX_WAIT && cash >= SLICE) {
      soldCash -= SLICE;
      lastBuyBar = i;
      lastTradeBar = i;
      return [buy(state)];
    }

    // 5) Pace rule: nothing has traded for PACE bars, so force one small trade to keep
    // the count healthy. Alternate sell/buy. A pace sell keeps at least PACE_FLOOR of
    // position value; a pace buy spends sell-cash only. When the planned side cannot
    // run at all, flip the alternation and restart the pace clock instead of spinning.
    if (i - lastTradeBar >= PACE) {
      if (paceSellNext && qty > 0n) {
        let q = sliceQty(c);
        if (q > qty) q = qty;
        if (valueAt(q, c) >= MIN_NOTIONAL && valueAt(qty - q, c) >= PACE_FLOOR) {
          soldCash += valueAt(q, c);
          lastSellBar = i;
          lastTradeBar = i;
          paceSellNext = false;
          return [sell(q)];
        }
      } else if (!paceSellNext && cash >= SLICE && soldCash > 0n) {
        soldCash -= SLICE;
        lastBuyBar = i;
        lastTradeBar = i;
        paceSellNext = true;
        return [buy(state)];
      } else {
        paceSellNext = !paceSellNext;
        lastTradeBar = i;
        return [];
      }
    }

    return [];
  },
});
