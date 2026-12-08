// BTC Ledger bot: deterministic EMA trend-follower with a portfolio drawdown
// guard. It trades ETH, SOL and RAY against BTC on 15-minute candles, keeping
// most of its paper money in BTC unless an asset is in a clear, slow uptrend,
// and it exits when the trend turns. Score = final BTC x (1 - worst drawdown),
// so shallow drawdowns matter as much as gains: the bot would rather sit in
// BTC than ride a falling asset.
//
// One file, Node 22, no imports, no network, no randomness, no clock: every
// decision is a pure function of the candles seen so far, so two runs on the
// same candles give byte-identical answers.
//
// The bot mirrors the replay's ledger in its own head (BTC balance, positions,
// pending orders, fills at the next candle's open, 0.3% fee) so it always knows
// its total holdings E and never asks for a buy it cannot afford.
//
// Rules it follows, per asset, on each candle line:
//   - Warm-up: no buys until it has seen WARMUP closes of that asset, so the
//     slow EMA is well formed before it trusts it.
//   - EMA trend: fast EMA (FAST_N candles, 6h) above slow EMA (SLOW_N
//     candles, 36h) means uptrend. Buy BUY_PCT percent of total holdings
//     when the trend is up and it holds none of the asset (less if the BTC
//     balance cannot cover BUY_PCT, never under the 20% minimum).
//   - Exit: sell 100% when the fast EMA falls back under the slow EMA.
//   - Cooldown: after a sell, do not re-buy the same asset for COOLDOWN
//     candles, so one whipsaw does not cost two fees.
//   - Portfolio guard: if total holdings fall GUARD_BP basis points under
//     their running peak, sell 100% of every held asset and cool down, so a
//     bad day for all three assets cannot sink the score at once.
//   - An order decided on an asset's line fills at that asset's next candle
//     open; if the next line comes later than one step, the order was rejected
//     and nothing changed. An order on the last step never fills, so the bot
//     simply holds there (a late buy would be wasted).
//
// What backtests rejected (see TUNING.md): faster EMAs (whipsaw, fee bleed),
// a trailing stop (dips recover; stops just pay fees), a slow-EMA slope
// filter (no measurable effect), and exiting when the close falls under the
// fast EMA (70+ trades, fee bleed).

const STEP_MS = 15 * 60_000;
const SCALE = 1_000_000n; // fixed-point scale for the EMAs (micro-pBTC)
const FAST_N = 24; // fast EMA length, candles (6h)
const SLOW_N = 144; // slow EMA length, candles (36h)
const WARMUP = 144; // closes to see before the first buy of an asset
const BUY_PCT = 33; // percent of total holdings per buy
const COOLDOWN = 4; // candles to wait after a sell before re-buying
const GUARD_BP = 400; // portfolio drawdown guard, basis points under peak equity
const GUARD_COOLDOWN = 8; // candles to wait after a guard sell
const HOLD = { action: 'hold' } as const;

// EMA weight k = 2 / (n + 1), kept as a fraction kNum / kDen so all math is integers.
const FAST_K_NUM = 2n;
const FAST_K_DEN = BigInt(FAST_N + 1);
const SLOW_K_NUM = 2n;
const SLOW_K_DEN = BigInt(SLOW_N + 1);

/** One asset's view: its EMAs, what the bot holds, pending orders. */
interface AssetView {
  emaFast: bigint; // fast EMA, scaled by SCALE
  emaSlow: bigint; // slow EMA, scaled by SCALE
  seen: number; // closes seen
  held: bigint; // units held (10^-12 units), as the bot's own ledger says
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
  cooldown: number; // candles left before it may buy again
}

const views = new Map<string, AssetView>();
let btc = 1_000_000_000_000n; // BTC balance, pBTC (the bot's own ledger)
let peakEquity = btc; // highest total holdings seen
let guardCooldown = 0; // candles left before any buy after a guard sell

function viewOf(asset: string): AssetView {
  let v = views.get(asset);
  if (v === undefined) {
    v = { emaFast: 0n, emaSlow: 0n, seen: 0, held: 0n, pending: null, cooldown: 0 };
    views.set(asset, v);
  }
  return v;
}

/** Total holdings E: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const [asset, v] of views) {
    if (v.held > 0n) {
      const latest = latestClose.get(asset);
      if (latest !== undefined) e += (v.held * latest) / 1_000_000_000_000n;
    }
  }
  return e;
}

const latestClose = new Map<string, bigint>();

/** Settle the pending order of this asset against this candle: it filled at the open when this is the very next step, else it was rejected. */
function settle(v: AssetView, t: number, open: bigint): void {
  if (v.pending === null) return;
  const p = v.pending;
  v.pending = null;
  if (t !== p.t + STEP_MS) return; // rejected (no candle at the next step): nothing changed
  if (p.side === 'buy') {
    const afterFee = (p.amount * 9970n) / 10000n;
    const qty = (afterFee * 1_000_000_000_000n) / open;
    if (qty === 0n) return; // rejected (zero qty): takes no BTC
    btc -= p.amount;
    v.held += qty;
  } else {
    const gross = (p.amount * open) / 1_000_000_000_000n;
    const proceeds = (gross * 9970n) / 10000n;
    btc += proceeds;
    v.held -= p.amount;
  }
}

/**
 * The decision for one candle line. A line it cannot read (never sent by the
 * replay: not JSON, a price that is not a U64 decimal of at most 20 digits)
 * is answered hold, so it stays in lockstep whatever comes.
 */
function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const v = viewOf(asset);
  const o = BigInt(open);
  const k = BigInt(close);
  const now = t as number;

  // The previous order on this asset filled at this candle's open (or not).
  settle(v, now, o);
  latestClose.set(asset, k);

  // Update trend state with this close.
  if (v.seen === 0) {
    v.emaFast = k * SCALE;
    v.emaSlow = k * SCALE;
  } else {
    v.emaFast += ((k * SCALE - v.emaFast) * FAST_K_NUM) / FAST_K_DEN;
    v.emaSlow += ((k * SCALE - v.emaSlow) * SLOW_K_NUM) / SLOW_K_DEN;
  }
  v.seen += 1;
  if (v.cooldown > 0) v.cooldown -= 1;
  if (guardCooldown > 0) guardCooldown -= 1;

  const e = equity();
  if (e > peakEquity) peakEquity = e;
  const uptrend = v.emaFast > v.emaSlow;
  const guardHit = e * 10000n < peakEquity * BigInt(10000 - GUARD_BP);

  // Exit first: a guard hit sells everything; otherwise a downtrend sells this asset.
  if (v.held > 0n) {
    if (guardHit || !uptrend) {
      v.pending = { side: 'sell', t: now, amount: v.held };
      v.cooldown = guardHit ? GUARD_COOLDOWN : COOLDOWN;
      if (guardHit) guardCooldown = GUARD_COOLDOWN;
      return { action: 'sell', pct: 100 };
    }
    return HOLD;
  }

  // Entry: uptrend, warmed up, no cooldown, and the BTC balance can cover it.
  if (uptrend && v.seen >= WARMUP && v.cooldown === 0 && guardCooldown === 0) {
    const waiting = [...views.values()].reduce((s, x) => (x.pending !== null && x.pending.side === 'buy' ? s + x.pending.amount : s), 0n);
    const available = btc - waiting;
    if (available > 0n) {
      const maxPct = Number((available * 100n) / e);
      const pct = Math.min(BUY_PCT, maxPct);
      if (pct >= 20) {
        const spend = (e * BigInt(pct)) / 100n;
        v.pending = { side: 'buy', t: now, amount: spend };
        return { action: 'buy', pct };
      }
    }
  }
  return HOLD;
}

/**
 * Every line of stdin, split on "\n" alone and decoded as UTF-8: a "\r" stays
 * inside its line (the replay never sends one), an empty line is a line, and
 * a last line with no newline is yielded too. Each is answered before the
 * next is read on.
 */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  // Wait for the pipe to take the answer before reading on: one line out per line in, in lockstep.
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
