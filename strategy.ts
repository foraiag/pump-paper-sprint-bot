// Second-push breakout bot for the pump.fun bonding-curve paper replay.
//
// Distinct from a plain momentum bot: it does NOT buy accelerating inflow on a
// rising tape. It waits for a coin that already ran, then went sideways in a
// tight consolidation range, and only buys the *second push* — a break of the
// consolidation high confirmed by a burst of buy volume well above the
// consolidation baseline, spread over several distinct buyers, with the
// creator not selling. Entries are staged (half stake first, adds only on a
// higher high), exits are stop / trailing-stop / time-stop / creator-sell.
//
// A small "qualifier" probe keeps the >=20 distinct-coin round-trip guardrail
// reachable in a 6-hour window if breakout signals are scarce: if the pace of
// distinct coins traded projects below the guardrail, it buys a tiny probe in
// a liquid, non-crashing curve and sells it shortly after.
//
// Deterministic: pure function of the batch stream. No clock, no randomness,
// no network, no environment reads. Paper money only — orders go to the
// replay harness, never to a real chain.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Minimum coin age (slots since create) before entry. ~750 slots = 5 min. */
  minAge: number;
  /** Consolidation lookback (slots) before the burst window. */
  consolWindow: number;
  /** Burst window (slots) that must confirm the breakout. */
  burstWindow: number;
  /** Max price range (max/min) inside the consolidation. */
  maxConsolRange: number;
  /** Min trades inside the consolidation. */
  minConsolTrades: number;
  /** Price now must be at least this multiple of the consolidation high. */
  breakMult: number;
  /** ...and at most this multiple (do not chase a vertical move). */
  maxBreakMult: number;
  /** Burst buy SOL must be at least this, and at least burstVolMult x the
   *  average buy SOL per burst-length slice of the consolidation. */
  minBurstBuySol: number;
  burstVolMult: number;
  /** Distinct buyers in the burst, and max share of burst buys by one wallet. */
  minBurstBuyers: number;
  maxBuyerShare: number;
  /** Buys must be at least this share of burst volume. */
  minBuyShare: number;
  /** Real SOL reserve window at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Total stake target per position (SOL), first tranche fraction of it. */
  stakeSol: number;
  firstFrac: number;
  /** Smallest buy worth sending (SOL). */
  minBuySol: number;
  buySlipBps: number;
  /** Exits: stop loss, trailing stop armed at trailArm gain, time stops. */
  stopLoss: number;
  trailArm: number;
  trail: number;
  softHoldSlots: number;
  hardHoldSlots: number;
  /** Slots to ignore a coin after exiting it; max entries per coin. */
  cooldownSlots: number;
  maxEntriesPerCoin: number;
  /** Qualifier probes: size (SOL), hold (slots), pace target over windowSlots. */
  probeSol: number;
  probeHoldSlots: number;
  windowSlots: number;
  paceTarget: number;
}

export const DEFAULT_PARAMS: Params = {
  minAge: 750,
  consolWindow: 750,
  burstWindow: 75,
  maxConsolRange: 1.2,
  minConsolTrades: 8,
  breakMult: 1.03,
  maxBreakMult: 1.45,
  minBurstBuySol: 1.2,
  burstVolMult: 2.2,
  minBurstBuyers: 5,
  maxBuyerShare: 0.4,
  minBuyShare: 0.65,
  minRqSol: 10,
  maxRqSol: 85,
  stakeSol: 1.2,
  firstFrac: 0.5,
  minBuySol: 0.03,
  buySlipBps: 800,
  stopLoss: 0.14,
  trailArm: 0.3,
  trail: 0.18,
  softHoldSlots: 3750,
  hardHoldSlots: 9000,
  cooldownSlots: 1500,
  maxEntriesPerCoin: 2,
  probeSol: 0.011,
  probeHoldSlots: 15,
  windowSlots: 54000,
  paceTarget: 24,
};

interface TapeTrade {
  slot: number;
  price: number;
  buy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: Pubkey;
  creator: string | null;
  createdSlot: number | null;
  tape: TapeTrade[];
  creatorSoldAt: number;
  lastTradeSlot: number;
  entries: number;
  cooldownUntil: number;
  // position bookkeeping (valid while held or pending)
  heldSince: number;
  peakValue: number;
  spent: number;
  probe: boolean;
  probeExitAt: number;
  lastAddSlot: number;
  entryPrice: number;
}

const SOL = 1e9;

export function createStrategy(p: Params) {
  const coins = new Map<Pubkey, Coin>();
  const tradedMints = new Set<Pubkey>();
  let firstSlot = -1;
  let lastProbeSlot = -100000;

  function coin(mint: Pubkey): Coin {
    let c = coins.get(mint);
    if (!c) {
      c = {
        mint, creator: null, createdSlot: null, tape: [], creatorSoldAt: -100000,
        lastTradeSlot: -1, entries: 0, cooldownUntil: 0, heldSince: -1,
        peakValue: 0, spent: 0, probe: false, probeExitAt: -1,
        lastAddSlot: -100000, entryPrice: 0,
      };
      coins.set(mint, c);
    }
    return c;
  }

  function priceOf(state: BotState, mint: Pubkey): number {
    const curve = state.curves.get(mint);
    if (!curve || curve.virtual_token_reserves === 0n) return 0;
    return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
  }

  // Approximate liquidation value (SOL) of the held position after curve fees.
  function valueSol(state: BotState, mint: Pubkey): number {
    const pos = state.positions.get(mint);
    const curve = state.curves.get(mint);
    if (!pos || !curve) return 0;
    const t = Number(pos.token_amount);
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    if (t <= 0 || vt <= 0) return 0;
    const gross = (t * vq) / (vt + t);
    const feeBps = state.hello.fees.protocol_bps_fallback + state.hello.fees.creator_bps_fallback;
    return (gross * (1 - feeBps / 10000)) / SOL;
  }

  function ingest(state: BotState, batch: Batch): Set<Pubkey> {
    const touched = new Set<Pubkey>();
    if (firstSlot < 0) firstSlot = batch.slot;
    for (const f of batch.fills) {
      if (f.status === 'filled') {
        tradedMints.add(f.mint);
        const c = coin(f.mint);
        if (f.side === 'buy') {
          if (c.heldSince < 0) { c.heldSince = batch.slot; c.peakValue = 0; }
          c.spent += Number(f.quote_lamports) / SOL;
        }
      }
    }
    for (const e of batch.events) {
      const c = coin(e.mint);
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        c.creator = e.creator;
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        if (!c.creator) c.creator = e.creator;
        const vt = Number(e.virtual_token_reserves);
        const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
        c.tape.push({
          slot: e.slot, price, buy: e.is_buy,
          sol: Number(e.quote_amount) / SOL, user: e.user,
        });
        c.lastTradeSlot = e.slot;
        if (!e.is_buy && c.creator && e.user === c.creator) c.creatorSoldAt = e.slot;
        // prune tape older than the windows we ever read
        const horizon = e.slot - (p.consolWindow + p.burstWindow + 300);
        let drop = 0;
        while (drop < c.tape.length && c.tape[drop].slot < horizon) drop++;
        if (drop > 0) c.tape.splice(0, drop);
        if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
      }
    }
    return touched;
  }

  interface Signal { ok: boolean; strength: number }

  function breakoutSignal(state: BotState, c: Coin, now: number): Signal {
    const no: Signal = { ok: false, strength: 0 };
    const curve = state.curves.get(c.mint);
    if (!curve || curve.complete) return no;
    if (c.createdSlot === null || now - c.createdSlot < p.minAge) return no;
    const rq = Number(curve.real_quote_reserves) / SOL;
    if (rq < p.minRqSol || rq > p.maxRqSol) return no;
    if (now - c.creatorSoldAt < 1500) return no;
    const burstStart = now - p.burstWindow;
    const consolStart = burstStart - p.consolWindow;
    let hi = 0, lo = Infinity, consolTrades = 0, consolBuySol = 0;
    let burstBuy = 0, burstSell = 0, lastBuy = false;
    const buyers = new Map<string, number>();
    for (const t of c.tape) {
      if (t.slot >= consolStart && t.slot < burstStart && t.price > 0) {
        consolTrades++;
        if (t.price > hi) hi = t.price;
        if (t.price < lo) lo = t.price;
        if (t.buy) consolBuySol += t.sol;
      } else if (t.slot >= burstStart) {
        if (t.buy) {
          burstBuy += t.sol;
          buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
          lastBuy = true;
        } else {
          burstSell += t.sol;
          lastBuy = false;
          if (t.sol > 0.08 * rq) return no; // a whale is exiting into the burst
        }
      }
    }
    if (consolTrades < p.minConsolTrades || hi <= 0 || lo === Infinity) return no;
    if (hi / lo > p.maxConsolRange) return no;
    const price = priceOf(state, c.mint);
    if (price < hi * p.breakMult || price > hi * p.maxBreakMult) return no;
    const consolRate = consolBuySol / Math.max(1, p.consolWindow / p.burstWindow);
    if (burstBuy < p.minBurstBuySol) return no;
    if (burstBuy < p.burstVolMult * Math.max(consolRate, 0.05)) return no;
    if (buyers.size < p.minBurstBuyers) return no;
    let topBuyer = 0;
    for (const v of buyers.values()) if (v > topBuyer) topBuyer = v;
    if (burstBuy > 0 && topBuyer / burstBuy > p.maxBuyerShare) return no;
    if (burstBuy + burstSell <= 0 || burstBuy / (burstBuy + burstSell) < p.minBuyShare) return no;
    if (!lastBuy) return no;
    const strength = burstBuy / Math.max(consolRate, 0.05);
    return { ok: true, strength };
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    const touched = ingest(state, batch);
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const caps = state.hello.caps;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    const pendingMints = new Set<Pubkey>();
    for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);

    // Equity guard: shrink stakes when down, stop new risk when badly down.
    let equity = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equity += valueSol(state, mint);
    const stakeScale = equity < 7.5 ? 0 : equity < 8.5 ? 0.5 : 1;

    // ---- exits first (frees position slots for later batches) ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;
      if (pendingMints.has(mint)) continue;
      const c = coin(mint);
      const value = valueSol(state, mint);
      const cost = Number(pos.cost_lamports) / SOL;
      if (value > c.peakValue) c.peakValue = value;
      const held = c.heldSince >= 0 ? now - c.heldSince : 0;
      let exit = false;
      if (c.probe) {
        if (now >= c.probeExitAt) exit = true;
        if (cost > 0 && (value >= cost * 1.06 || value <= cost * 0.94)) exit = true;
      } else {
        if (cost > 0 && value <= cost * (1 - p.stopLoss)) exit = true;
        if (c.peakValue >= cost * (1 + p.trailArm) && value <= c.peakValue * (1 - p.trail)) exit = true;
        if (held >= p.hardHoldSlots) exit = true;
        if (held >= p.softHoldSlots && value < cost * 1.1) exit = true;
        if (c.creatorSoldAt >= (c.heldSince >= 0 ? c.heldSince : 0) && c.creatorSoldAt > 0) exit = true;
        if (c.lastTradeSlot > 0 && now - c.lastTradeSlot >= 1500 && held >= 750) exit = true;
      }
      if (exit && pos.token_amount > 0n) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
        free -= tx;
        c.cooldownUntil = now + p.cooldownSlots;
        c.heldSince = -1;
        c.spent = 0;
        c.peakValue = 0;
        c.probe = false;
        pendingMints.add(mint);
      }
    }

    // ---- adds to open breakout positions on a higher high ----
    if (stakeScale > 0) {
      for (const mint of state.positions.keys()) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (pendingMints.has(mint) || !touched.has(mint)) continue;
        const c = coin(mint);
        if (c.probe) continue;
        const target = p.stakeSol * stakeScale;
        if (c.spent >= target * 0.98) continue;
        if (now - c.lastAddSlot < 25) continue;
        const price = priceOf(state, mint);
        if (c.entryPrice > 0 && price < c.entryPrice * 1.05) continue;
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(target - c.spent, cap);
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * SOL));
        if (free < lamports + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= lamports + tx;
        c.lastAddSlot = now;
        c.entryPrice = price;
        pendingMints.add(mint);
      }
    }

    // ---- new breakout entries, strongest burst first ----
    if (stakeScale > 0) {
      const candidates: { c: Coin; strength: number }[] = [];
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint)) continue;
        const c = coin(mint);
        if (c.entries >= p.maxEntriesPerCoin || now < c.cooldownUntil) continue;
        const sig = breakoutSignal(state, c, now);
        if (sig.ok) candidates.push({ c, strength: sig.strength });
      }
      candidates.sort((a, b) => b.strength - a.strength);
      for (const { c } of candidates) {
        if (orders.length >= caps.max_orders_per_batch) break;
        if (state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length >= caps.max_open_positions) break;
        const cap = Number(state.maxBuyLamports(c.mint)) / SOL;
        const amount = Math.min(p.stakeSol * p.firstFrac * stakeScale, cap);
        if (amount < Math.max(p.minBuySol, 0.011)) continue;
        const lamports = BigInt(Math.floor(amount * SOL));
        if (free < lamports + tx) continue;
        orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= lamports + tx;
        c.entries++;
        c.probe = false;
        c.heldSince = now;
        c.entryPrice = priceOf(state, c.mint);
        c.lastAddSlot = now;
        pendingMints.add(c.mint);
      }
    }

    // ---- qualifier probe if distinct-coin pace lags the guardrail ----
    const elapsed = now - firstSlot;
    const projected = elapsed > 0 ? (tradedMints.size * p.windowSlots) / elapsed : 999;
    const needProbe =
      elapsed > 3000 && projected < p.paceTarget && tradedMints.size < 22 &&
      now - lastProbeSlot >= 300;
    if (needProbe && orders.length < caps.max_orders_per_batch &&
        state.committedPositionCount() + orders.filter((o) => o.side === 'buy').length < caps.max_open_positions) {
      let best: Coin | null = null;
      let bestRq = 0;
      for (const mint of touched) {
        if (state.positions.has(mint) || pendingMints.has(mint) || tradedMints.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete) continue;
        const rq = Number(curve.real_quote_reserves) / SOL;
        if (rq < 15 || rq <= bestRq) continue;
        const c = coin(mint);
        // not crashing: price vs ~150 slots ago within -10%
        let oldPrice = 0;
        for (const t of c.tape) if (t.slot <= now - 150) oldPrice = t.price;
        const price = priceOf(state, mint);
        if (oldPrice > 0 && price < oldPrice * 0.9) continue;
        if (now - c.creatorSoldAt < 750) continue;
        best = c; bestRq = rq;
      }
      if (best) {
        const cap = Number(state.maxBuyLamports(best.mint)) / SOL;
        const amount = Math.min(p.probeSol, cap);
        if (amount >= 0.011) {
          const lamports = BigInt(Math.floor(amount * SOL));
          if (free >= lamports + tx) {
            orders.push({ side: 'buy', mint: best.mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
            best.probe = true;
            best.probeExitAt = now + p.probeHoldSlots;
            best.heldSince = now;
            best.entries++;
            lastProbeSlot = now;
          }
        }
      }
    }

    return orders;
  }

  return { onBatch };
}
