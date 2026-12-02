// BandTrader, 24-hour edition — long-only BTC bot for the 1-minute bars race.
//
// Approach: minute bars offer no reliable directional signal once the harness's
// fees, slippage and impact are charged, so this bot does not try to predict. It
// gets fully invested early, stays invested to keep the market's drift, and
// harvests small mean-reversion swings around a 20-bar average: trim a slice
// when price stretches above the average, restore it when price sags below or
// after a short wait. A watchdog forces a trade whenever the book has been idle
// too long, so the entry stays active in dead-flat stretches.
//
// Everything below is exact integer arithmetic on BigInt, matching the offline
// model bar for bar: averages truncate, the bps deviation floors (even when
// negative), and sell slices are rounded up so a slice is never worth less than
// the engine's $100 decision-time minimum. No wall clock and no randomness are
// consulted, so both grading replays emit the same orders.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Tuned on this race's 1,440-bar development window; kept identical to the
// parameter set the research sweep settled on.
const WINDOW_BARS = 20; // closes in the rolling average
const SELL_TRIGGER_BPS = 10n; // trim at average + 10 bps
const REBUY_TRIGGER_BPS = 15n; // restore at average - 15 bps
const SLICE_QUOTE = 100_000_000n; // one slice: $100 (quote units, scale 6)
const LADDER_STEPS = 10; // opening buys, one per bar
const SELL_CASH_LIMIT = 300_000_000n; // stop trimming once $300 of sell cash is held
const REBUY_DELAY_BARS = 12; // idle bars after a trim before the timer restores it
const IDLE_LIMIT_BARS = 15; // bars with no trade before the watchdog steps in
const PACE_SELL_FLOOR = 300_000_000n; // a watchdog sell leaves >= $300 invested
const SLIPPAGE_LIMIT_BPS = 100;
const ENGINE_MIN_NOTIONAL = 100_000_000n;
const NO_BAR = -1_000_000_000; // marker for "this event has not happened yet"

// BigInt division truncates toward zero; the model floors. The two disagree by
// one unit on negative non-multiples, which can flip a borderline band signal,
// so negative numerators go through this helper.
function floorDivide(numerator: bigint, denominator: bigint): bigint {
  if (numerator >= 0n) return numerator / denominator;
  return -((-numerator + denominator - 1n) / denominator);
}

class MeanBandTrader {
  private history: bigint[] = []; // all closes for the traded symbol, in arrival order
  private tradedSymbol: string | null = null;
  private quotePerUnit = 10_000_000n; // qty * price / quotePerUnit = quote value
  private sellCashHeld = 0n; // proceeds of trims not yet spent on restores
  private barOfLastTrim = NO_BAR;
  private barOfLastRestore = NO_BAR;
  private barOfLastTrade = NO_BAR;
  private ladderFilled = 0;
  private watchdogSellsNext = true; // watchdog alternates trim / restore

  onHello(state: BarsState): void {
    const first = state.hello.symbols[0]!;
    const exponent = first.qty_scale + first.price_scale - state.hello.capital.quote_scale;
    this.quotePerUnit = 10n ** BigInt(exponent);
  }

  private quoteValue(quantity: bigint, price: bigint): bigint {
    return (quantity * price) / this.quotePerUnit;
  }

  // Smallest quantity whose value at `close` reaches one slice: the +1 rounds
  // the slice up so the engine's minimum-notional test always passes.
  private trimQuantity(close: bigint): bigint {
    return (SLICE_QUOTE * 10_000_000n) / close + 1n;
  }

  private buyOrder(): BuyInput {
    return {
      side: 'buy',
      symbol: this.tradedSymbol!,
      notional_quote_units: SLICE_QUOTE,
      max_slippage_bps: SLIPPAGE_LIMIT_BPS,
    };
  }

  private sellOrder(quantity: bigint): SellInput {
    return {
      side: 'sell',
      symbol: this.tradedSymbol!,
      qty: quantity,
      max_slippage_bps: SLIPPAGE_LIMIT_BPS,
    };
  }

  private recordRestore(barIndex: number): void {
    this.sellCashHeld -= SLICE_QUOTE;
    this.barOfLastRestore = barIndex;
    this.barOfLastTrade = barIndex;
  }

  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    // Only a batch carrying a fresh bar for our symbol can change anything.
    const fresh = batch.bars.find((b) => this.tradedSymbol === null || b.symbol === this.tradedSymbol);
    if (fresh === undefined) return [];
    if (this.tradedSymbol === null) this.tradedSymbol = fresh.symbol;
    const close = BigInt(fresh.c);
    this.history.push(close);
    const barIndex = this.history.length - 1;

    // Warm-up bars still feed the average, but orders placed on them are
    // rejected by the harness, so the ladder must not start counting yet.
    if (state.warmingUp) return [];

    const held = state.positions.get(this.tradedSymbol)?.qty ?? 0n;
    const cashAvailable = state.cash;

    // Opening ladder: one $100 buy per bar until all ten slices are in.
    if (this.ladderFilled < LADDER_STEPS && cashAvailable >= SLICE_QUOTE) {
      this.ladderFilled += 1;
      this.barOfLastRestore = barIndex;
      this.barOfLastTrade = barIndex;
      return [this.buyOrder()];
    }

    // The band is only defined once a full window of closes exists.
    if (barIndex < WINDOW_BARS) return [];
    let windowSum = 0n;
    for (let k = barIndex - WINDOW_BARS + 1; k <= barIndex; k++) windowSum += this.history[k]!;
    const average = windowSum / BigInt(WINDOW_BARS);
    const deviationBps = floorDivide((close - average) * 10_000n, average);

    // Trim: price is stretched above the average and the sell-cash bucket is
    // not yet full. The slice never exceeds the position actually held.
    if (deviationBps >= SELL_TRIGGER_BPS && held > 0n && this.sellCashHeld < SELL_CASH_LIMIT) {
      let quantity = this.trimQuantity(close);
      if (quantity > held) quantity = held;
      const worth = this.quoteValue(quantity, close);
      if (worth >= ENGINE_MIN_NOTIONAL) {
        this.sellCashHeld += worth;
        this.barOfLastTrim = barIndex;
        this.barOfLastTrade = barIndex;
        return [this.sellOrder(quantity)];
      }
    }

    // Restore on weakness: price sagged through the lower band and there is
    // sell cash waiting to go back in.
    if (deviationBps <= -REBUY_TRIGGER_BPS && cashAvailable >= SLICE_QUOTE && this.sellCashHeld > 0n) {
      this.recordRestore(barIndex);
      return [this.buyOrder()];
    }

    // Restore on time: sell cash that has sat idle for REBUY_DELAY_BARS goes
    // back in regardless of the band, so a rally is never ridden from cash.
    if (this.sellCashHeld > 0n && barIndex - this.barOfLastTrim >= REBUY_DELAY_BARS && cashAvailable >= SLICE_QUOTE) {
      this.recordRestore(barIndex);
      return [this.buyOrder()];
    }

    // Watchdog: IDLE_LIMIT_BARS without any trade means the band has gone
    // quiet, so force one slice through. The watchdog alternates trim and
    // restore; a watchdog trim must leave PACE_SELL_FLOOR of position value
    // behind, and a watchdog restore spends sell cash only. If the planned
    // side cannot run at all, flip the alternation and restart the idle clock
    // rather than retrying the same impossible side every bar.
    if (barIndex - this.barOfLastTrade >= IDLE_LIMIT_BARS) {
      if (this.watchdogSellsNext && held > 0n) {
        let quantity = this.trimQuantity(close);
        if (quantity > held) quantity = held;
        const worth = this.quoteValue(quantity, close);
        const remaining = this.quoteValue(held - quantity, close);
        if (worth >= ENGINE_MIN_NOTIONAL && remaining >= PACE_SELL_FLOOR) {
          this.sellCashHeld += worth;
          this.barOfLastTrim = barIndex;
          this.barOfLastTrade = barIndex;
          this.watchdogSellsNext = false;
          return [this.sellOrder(quantity)];
        }
      } else if (!this.watchdogSellsNext && cashAvailable >= SLICE_QUOTE && this.sellCashHeld > 0n) {
        this.recordRestore(barIndex);
        this.watchdogSellsNext = true;
        return [this.buyOrder()];
      } else {
        this.watchdogSellsNext = !this.watchdogSellsNext;
        this.barOfLastTrade = barIndex;
        return [];
      }
    }

    return [];
  }
}

const trader = new MeanBandTrader();

await runBars({
  onHello: (state) => trader.onHello(state),
  onBatch: (state, batch) => trader.onBatch(state, batch),
});
