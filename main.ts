// Launch-window sniper for the pump.fun 6h paper replay.
//
// The bot speaks agent-fun/replay/v2 itself: it reads the hello line, then one
// batch per slot, and answers every batch with a reply holding its orders.
// Nothing here reads a clock, the environment, or a random source; every
// decision is a pure function of the batches seen so far, so two runs over
// the same window produce byte-identical orders.
//
// Idea: most new curves die within slots, and the fees on both sides mean a
// late chase starts deep underwater. The only entries with a chance are
// launches where the creator committed real SOL, a few other wallets joined
// in the opening tape, nobody has sold yet, and the price has not already
// run away from the create price. Buys use tight slippage so a fill that
// would chase a spike is rejected instead of filled badly. Exits are
// mechanical: hard stop, trailing take-profit once a position has run,
// creator-sell exit, stagnation exit, and a hard maximum hold.
//
// Guardrails need at least 20 round trips of 0.01 SOL or more on distinct
// coins inside six hours, so entry filters widen in tiers when the trip
// pace falls behind target; looser tiers stake less, so the trips bought
// purely for pace bleed as little as possible.

const SOL = 1_000_000_000n;
const MIN_STAKE = 12_000_000n; // 0.012 SOL, above the 0.01 round-trip floor
const TARGET_TRIPS_PER_6H = 30;
const SLOTS_PER_6H = 54_000; // ~0.4s per slot
const MAX_HOLD_SLOTS = 16;

interface Tape {
  createdSlot: number;
  creator: string;
  creatorBuy: bigint;
  buyers: Set<string>;
  sells: number;
  buyLamports: bigint;
  sellLamports: bigint;
  virtualQuote: bigint;
  virtualToken: bigint;
  realQuote: bigint;
  initPrice: number; // virtualQuote / virtualToken at create
  complete: boolean;
  creatorSold: boolean;
}

interface Held {
  tokens: bigint;
  cost: bigint;
  entrySlot: number;
  peakRatio: number;
}

const tape = new Map<string, Tape>();
const held = new Map<string, Held>();
const attempted = new Set<string>();
const pendingById = new Map<string, { mint: string; side: string; amount: bigint }>();
const pendingBuyMints = new Set<string>();
const pendingSellMints = new Set<string>();

let cash = 0n;
let firstSlot = -1;
let tripsStarted = 0;
let orderSeq = 0;
let maxOpen = 5;
let maxOrders = 16;
let reserveCapBps = 100n;

function priceOf(t: Tape): number {
  if (t.virtualToken === 0n) return 0;
  return Number(t.virtualQuote) / Number(t.virtualToken);
}

// What selling `tokens` would gross at the latest reserves, before sell fees:
// the curve pays virtualQuote * tokens / (virtualToken + tokens).
function exitRatio(t: Tape, h: Held): number {
  if (h.cost === 0n || t.virtualToken === 0n) return 1;
  const gross = (t.virtualQuote * h.tokens) / (t.virtualToken + h.tokens);
  return Number(gross) / Number(h.cost);
}

interface Tier {
  maxAge: number;
  minCreatorBuy: bigint;
  maxBuyers: number;
  minBuyers: number;
  maxPriceRatio: number;
  stake: bigint;
  slippageBps: number;
}

const TIERS: Tier[] = [
  { maxAge: 3, minCreatorBuy: 3n * SOL, maxBuyers: 5, minBuyers: 3, maxPriceRatio: 1.2, stake: 20_000_000n, slippageBps: 200 },
  { maxAge: 4, minCreatorBuy: 2n * SOL, maxBuyers: 6, minBuyers: 3, maxPriceRatio: 1.35, stake: 18_000_000n, slippageBps: 250 },
  { maxAge: 6, minCreatorBuy: (3n * SOL) / 2n, maxBuyers: 8, minBuyers: 3, maxPriceRatio: 1.6, stake: 15_000_000n, slippageBps: 300 },
  { maxAge: 10, minCreatorBuy: SOL, maxBuyers: 12, minBuyers: 3, maxPriceRatio: 2.2, stake: 13_000_000n, slippageBps: 400 },
];

function tierFor(slot: number): number {
  const elapsed = Math.max(0, slot - firstSlot);
  const target = (elapsed * TARGET_TRIPS_PER_6H) / SLOTS_PER_6H;
  const deficit = target - tripsStarted;
  if (deficit > 12) return 3;
  if (deficit > 7) return 2;
  if (deficit > 3) return 1;
  return 0;
}

function sellWanted(t: Tape | undefined, h: Held, slot: number): number {
  // Returns sell slippage bps when the position should close, else 0.
  const holdSlots = slot - h.entrySlot;
  if (t === undefined) return holdSlots >= MAX_HOLD_SLOTS ? 1500 : 0;
  const ratio = exitRatio(t, h);
  if (ratio > h.peakRatio) h.peakRatio = ratio;
  if (ratio <= 0.88) return 1200; // hard stop
  if (holdSlots >= 3 && ratio < 0.97) return 1000; // early fade
  if (t.creatorSold && ratio < 1.8) return 1000; // creator is leaving
  if (ratio >= 1.8) return 800; // lock a big run before it round-trips
  if (h.peakRatio >= 1.2 && ratio <= h.peakRatio * 0.88) return 800; // trailing
  if (holdSlots >= 6 && ratio < 1.08) return 800; // stagnation: recycle the slot
  if (holdSlots >= MAX_HOLD_SLOTS) return 1000; // hard maximum hold
  return 0;
}

function entryStake(t: Tape, tier: Tier, slot: number): bigint {
  const age = slot - t.createdSlot;
  if (age < 0 || age > tier.maxAge) return 0n;
  if (t.complete || t.creatorSold) return 0n;
  if (t.creatorBuy < tier.minCreatorBuy) return 0n;
  if (t.buyers.size < tier.minBuyers || t.buyers.size > tier.maxBuyers) return 0n;
  if (t.sells > 0 && t.sellLamports * 20n > t.buyLamports * 3n) return 0n; // sells > 15% of buys
  if (t.buyLamports < t.creatorBuy * 2n) return 0n;
  if (t.initPrice <= 0) return 0n;
  if (priceOf(t) / t.initPrice > tier.maxPriceRatio) return 0n;
  // The harness caps one batch's buys on a mint at reserveCapBps of its real
  // SOL reserve; stay just under that cap and never below the stake floor.
  const cap = ((t.realQuote * reserveCapBps) / 10_000n) * 98n / 100n;
  const stake = tier.stake < cap ? tier.stake : cap;
  return stake >= MIN_STAKE ? stake : 0n;
}

function freeCash(): bigint {
  let free = cash;
  for (const p of pendingById.values()) {
    free -= 200_000n; // tx-fee headroom per pending order
    if (p.side === 'buy') free -= p.amount;
  }
  return free;
}

type Order = Record<string, unknown>;

function decide(slot: number): Order[] {
  const orders: Order[] = [];

  // Exits first: freeing a position slot matters more than a new entry.
  for (const [mint, h] of held) {
    if (orders.length >= maxOrders) break;
    if (pendingSellMints.has(mint)) continue;
    const slippage = sellWanted(tape.get(mint), h, slot);
    if (slippage === 0) continue;
    const id = `s${++orderSeq}`;
    orders.push({ side: 'sell', client_id: id, mint, token_amount: h.tokens.toString(), max_slippage_bps: slippage });
    pendingById.set(id, { mint, side: 'sell', amount: h.tokens });
    pendingSellMints.add(mint);
  }

  const committed = new Set<string>([...held.keys(), ...pendingBuyMints]).size;
  let room = Math.min(maxOpen - committed, 3, maxOrders - orders.length);
  if (room <= 0) return orders;

  // Pace cap: when trips are well ahead of target, stop opening new ones
  // and let the fee bleed stop with them; exits still run above.
  const elapsed = Math.max(0, slot - firstSlot);
  if (tripsStarted > (elapsed * TARGET_TRIPS_PER_6H) / SLOTS_PER_6H + 6) return orders;
  const tier = TIERS[tierFor(slot)];
  // Freshest, most creator-committed launches first.
  const candidates: { mint: string; t: Tape; stake: bigint }[] = [];
  for (const [mint, t] of tape) {
    if (attempted.has(mint) || held.has(mint) || pendingBuyMints.has(mint)) continue;
    const stake = entryStake(t, tier, slot);
    if (stake > 0n) candidates.push({ mint, t, stake });
  }
  candidates.sort((a, b) =>
    a.t.createdSlot !== b.t.createdSlot
      ? b.t.createdSlot - a.t.createdSlot
      : a.t.creatorBuy === b.t.creatorBuy
        ? (a.mint < b.mint ? -1 : 1)
        : a.t.creatorBuy > b.t.creatorBuy ? -1 : 1,
  );

  for (const c of candidates) {
    if (room <= 0) break;
    if (c.stake + 1_000_000n > freeCash()) continue;
    const id = `b${++orderSeq}`;
    orders.push({ side: 'buy', client_id: id, mint: c.mint, quote_lamports: c.stake.toString(), max_slippage_bps: tier.slippageBps });
    pendingById.set(id, { mint: c.mint, side: 'buy', amount: c.stake });
    pendingBuyMints.add(c.mint);
    attempted.add(c.mint);
    tripsStarted++;
    room--;
  }
  return orders;
}

function onEvent(e: any): void {
  if (e.event === 'CreateEvent') {
    const vq = BigInt(e.virtual_quote_reserves);
    const vt = BigInt(e.virtual_token_reserves);
    tape.set(e.mint, {
      createdSlot: e.slot,
      creator: e.creator,
      creatorBuy: 0n,
      buyers: new Set(),
      sells: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      virtualQuote: vq,
      virtualToken: vt,
      realQuote: 0n,
      initPrice: vt === 0n ? 0 : Number(vq) / Number(vt),
      complete: false,
      creatorSold: false,
    });
    return;
  }
  if (e.event === 'CompleteEvent') {
    const t = tape.get(e.mint);
    if (t) t.complete = true;
    return;
  }
  if (e.event !== 'TradeEvent') return;
  let t = tape.get(e.mint);
  if (t === undefined) {
    // First seen through a trade: age unknown, so it can never pass the
    // launch-age filter; still track reserves in case we somehow hold it.
    t = {
      createdSlot: -1_000_000,
      creator: e.creator,
      creatorBuy: 0n,
      buyers: new Set(),
      sells: 0,
      buyLamports: 0n,
      sellLamports: 0n,
      virtualQuote: 0n,
      virtualToken: 0n,
      realQuote: 0n,
      initPrice: 0,
      complete: false,
      creatorSold: false,
    };
    tape.set(e.mint, t);
  }
  const amount = BigInt(e.quote_amount);
  if (e.is_buy) {
    t.buyers.add(e.user);
    t.buyLamports += amount;
    if (e.user === t.creator) t.creatorBuy += amount;
  } else {
    t.sells++;
    t.sellLamports += amount;
    if (e.user === t.creator) t.creatorSold = true;
  }
  t.virtualQuote = BigInt(e.virtual_quote_reserves);
  t.virtualToken = BigInt(e.virtual_token_reserves);
  t.realQuote = BigInt(e.real_quote_reserves);
}

function onBatch(batch: any): Order[] {
  const slot: number = batch.slot;
  if (firstSlot < 0) firstSlot = slot;

  for (const f of batch.fills ?? []) {
    const p = pendingById.get(f.client_id);
    if (p) {
      pendingById.delete(f.client_id);
      if (p.side === 'buy') pendingBuyMints.delete(p.mint);
      else pendingSellMints.delete(p.mint);
    }
    if (f.side === 'buy' && f.status === 'filled' && !held.has(f.mint)) {
      held.set(f.mint, { tokens: BigInt(f.token_amount), cost: BigInt(f.quote_lamports), entrySlot: f.slot, peakRatio: 1 });
    }
    if (f.side === 'sell' && f.status === 'filled') held.delete(f.mint);
  }

  cash = BigInt(batch.account.cash_lamports);
  // Reconcile with the account: it is the truth for tokens and cost.
  const seen = new Set<string>();
  for (const pos of batch.account.positions ?? []) {
    const tokens = BigInt(pos.token_amount);
    if (tokens === 0n) continue;
    seen.add(pos.mint);
    const h = held.get(pos.mint);
    if (h) {
      h.tokens = tokens;
      h.cost = BigInt(pos.cost_lamports);
    } else {
      held.set(pos.mint, { tokens, cost: BigInt(pos.cost_lamports), entrySlot: slot, peakRatio: 1 });
    }
  }
  for (const mint of [...held.keys()]) if (!seen.has(mint)) held.delete(mint);

  for (const m of batch.marks ?? []) {
    const t = tape.get(m.mint);
    if (!t) continue;
    t.virtualQuote = BigInt(m.virtual_quote_reserves);
    t.virtualToken = BigInt(m.virtual_token_reserves);
    t.realQuote = BigInt(m.real_quote_reserves);
  }
  for (const e of batch.events ?? []) onEvent(e);

  // Prune stale launch tape so a six-hour window stays light; held and
  // attempted mints keep their record.
  if (tape.size > 4000) {
    for (const [mint, t] of tape) {
      if (slot - t.createdSlot > 400 && !held.has(mint)) tape.delete(mint);
    }
  }

  return decide(slot);
}

const decoder = new TextDecoder();
let buffer = '';
for await (const chunk of process.stdin) {
  buffer += decoder.decode(chunk as Uint8Array, { stream: true });
  let nl = buffer.indexOf('\n');
  while (nl >= 0) {
    const line = buffer.slice(0, nl).trim();
    buffer = buffer.slice(nl + 1);
    nl = buffer.indexOf('\n');
    if (line === '') continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cash = BigInt(msg.capital.lamports);
      maxOpen = msg.caps.max_open_positions;
      maxOrders = msg.caps.max_orders_per_batch;
      reserveCapBps = BigInt(msg.caps.max_order_bps_of_real_reserve);
    } else if (msg.type === 'batch') {
      const orders = onBatch(msg);
      process.stdout.write(`${JSON.stringify({ type: 'reply', seq: msg.seq, orders })}\n`);
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
}
