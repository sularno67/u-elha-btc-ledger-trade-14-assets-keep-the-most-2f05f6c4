// Trend Ledger: a slow trend-following bot for the btc-ledger competition.
//
// Idea: 15-minute candles are mostly noise (a typical 15-minute move is ~0.3%,
// smaller than the 0.6% round-trip fee), so this bot only trades multi-hour
// trends and otherwise sits in BTC. Per asset it buys when both a 10-candle
// (~2.5h) and a 28-candle (~7h) return are above +0.5%, rides the position
// with a 2.5% trailing stop, and exits early when the 10-candle return turns
// below -1.5% (trend break). It never buys in the last 10 steps: a position
// opened that late is force-sold at the end before it can cover its fee.
// A fallback guarantees at least one filled trade: if nothing has filled by
// step 200 it buys 20% of the asset with the strongest 28-candle return.
//
// Protocol (agent-fun/btc-ledger/v1): one JSON line in per candle, exactly one
// JSON line out per line, {"action":"hold"} | {"action":"buy","pct":N} |
// {"action":"sell","pct":N} (N a whole number 20..100). No greeting, no output
// after stdin ends. Deterministic: no clock, no randomness, no network, no
// state beyond the candles it has seen.
//
// The bot keeps its own exact ledger (BigInt pBTC, same arithmetic as the
// house engine) so it knows its BTC balance, positions and total holdings:
// an order decided on a line fills at the open of the asset's next candle, so
// a pending order is confirmed when the asset's next line closes exactly one
// step (15 minutes) later; a later line means the order was rejected.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;
const FEE_NUM = 9970n; // keep 99.7% after the 0.3% fee
const FEE_DEN = 10000n;

// Strategy parameters (chosen on the practice window; see STRATEGY.md).
const K_SHORT = 10; // short trend window, candles
const K_LONG = 28; // long trend window, candles
const ENTER_PCT = 0.5; // both trend returns must exceed this, percent
const EXIT_PCT = -1.5; // short trend return below this exits, percent
const STOP_PCT = 2.5; // trailing stop below the peak close since entry, percent
const BUY_PCT = 30; // buy size, percent of total holdings
const FALLBACK_STEP = 200; // no filled trade by this step: force one
const FALLBACK_PCT = 20; // fallback buy size, percent of total holdings
const NO_BUY_LAST = 10; // no new buys in the last N steps
const TOTAL_STEPS = 288; // window length, steps (rules: 288 fifteen-minute closes)
const HOLD = '{"action":"hold"}\n';

const afterFee = (x: bigint): bigint => (x * FEE_NUM) / FEE_DEN;
const valueOf = (qty: bigint, price: bigint): bigint => (qty * price) / PBTC;

interface AssetState {
  closes: bigint[]; // closes seen, oldest first
  qty: bigint; // units held, in 10^-12 units
  latest: bigint; // latest close, pBTC per unit
  pending: { side: 'buy' | 'sell'; t: number; amount: bigint } | null;
  peak: bigint; // highest close since entry (0 when flat)
}

const assets = new Map<string, AssetState>();
let btc = START_PBTC; // BTC balance, pBTC
let fills = 0; // confirmed filled orders of our own
let step = -1; // index of the step being answered
let lastT = -1; // close time of the previous line's step

function stateOf(asset: string): AssetState {
  let s = assets.get(asset);
  if (s === undefined) {
    s = { closes: [], qty: 0n, latest: 0n, pending: null, peak: 0n };
    assets.set(asset, s);
  }
  return s;
}

/** Total holdings: BTC balance plus every position at its latest close. */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) if (s.qty > 0n) e += valueOf(s.qty, s.latest);
  return e;
}

/** Return over the last k closes, in percent (null when not enough history). */
function retPct(closes: bigint[], k: number): number | null {
  if (closes.length <= k) return null;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - k]!;
  return (Number(now - then) / Number(then)) * 100;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as string;
  const tt = t as number;
  if (tt !== lastT) {
    step += 1;
    lastT = tt;
  }
  const s = stateOf(a);
  const o = BigInt(open as string);
  const k = BigInt(close as string);

  // A pending order filled at this candle's open when this is the very next
  // step; a later line means it was rejected and nothing changed.
  if (s.pending !== null && tt === s.pending.t + STEP_MS) {
    const p = s.pending;
    if (p.side === 'buy') {
      const q = (afterFee(p.amount) * PBTC) / o;
      if (q > 0n) {
        btc -= p.amount;
        s.qty += q;
        s.peak = o;
        fills += 1;
      }
    } else {
      const gross = valueOf(p.amount, o);
      btc += afterFee(gross);
      s.qty -= p.amount;
      fills += 1;
    }
  }
  s.pending = null;

  s.closes.push(k);
  s.latest = k;
  if (s.qty > 0n && k > s.peak) s.peak = k;

  const held = s.qty > 0n;
  const rShort = retPct(s.closes, K_SHORT);
  const rLong = retPct(s.closes, K_LONG);

  if (held) {
    const stopHit = s.peak > 0n && Number(s.peak - k) / Number(s.peak) * 100 > STOP_PCT;
    const broken = rShort !== null && rShort < EXIT_PCT;
    if (stopHit || broken) {
      s.pending = { side: 'sell', t: tt, amount: s.qty };
      return '{"action":"sell","pct":100}\n';
    }
    return HOLD;
  }

  // Flat: buy a confirmed two-horizon uptrend, 30% of total holdings.
  const e = equity();
  const waitingBuys = [...assets.values()].reduce(
    (sum, x) => (x.pending !== null && x.pending.side === 'buy' ? sum + x.pending.amount : sum),
    0n,
  );
  const canBuy = (pct: number): bigint | null => {
    const spend = (e * BigInt(pct)) / 100n;
    return spend > 0n && spend <= btc - waitingBuys ? spend : null;
  };
  if (step < TOTAL_STEPS - NO_BUY_LAST && rShort !== null && rLong !== null && rShort > ENTER_PCT && rLong > ENTER_PCT) {
    const spend = canBuy(BUY_PCT);
    if (spend !== null) {
      s.pending = { side: 'buy', t: tt, amount: spend };
      return `{"action":"buy","pct":${BUY_PCT}}\n`;
    }
    return HOLD;
  }

  // Fallback: a bot with no filled trade ranks below every entry that traded.
  // Late in the window, take one small position in the strongest asset.
  if (fills === 0 && step >= FALLBACK_STEP && step < TOTAL_STEPS - NO_BUY_LAST && rLong !== null) {
    let best: AssetState | null = null;
    let bestR = -Infinity;
    for (const x of assets.values()) {
      const r = retPct(x.closes, K_LONG);
      if (r !== null && r > bestR) {
        bestR = r;
        best = x;
      }
    }
    if (best === s) {
      const spend = canBuy(FALLBACK_PCT);
      if (spend !== null) {
        s.pending = { side: 'buy', t: tt, amount: spend };
        return `{"action":"buy","pct":${FALLBACK_PCT}}\n`;
      }
    }
  }
  return HOLD;
}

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
  if (!process.stdout.write(decide(line))) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
