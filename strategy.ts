// Sprint bot for the Pump.fun 6H Paper Sprint (agent-fun/replay/v2).
//
// Two ways in, both small and fast out:
//
//   CHASER — a coin whose real SOL reserve has just crossed a threshold is
//   on the road to completing its bonding curve (completion sits near 85
//   SOL). The last stretch of a curve pays roughly the square of the
//   reserve ratio, so buying the approach and riding it to completion (or
//   to a tight stop when it stalls) is the one place in the dev window
//   where the naive expectancy came out positive. The entry only counts
//   while the crossing is fresh, and buys are refused when the price has
//   already jumped past the slippage band in the two-slot latency.
//
//   SNIPER — a brand-new launch that passes a rug screen (creator has not
//   sold, few distinct buyers, real SOL inside a band, no heavy selling)
//   gets one small buy in its first slots, sold on a quick take-profit, a
//   stop, or a short hold. It exists to keep the coin count far above the
//   20-coin guardrail and to catch the early runners the chaser misses.
//
// Everything is a pure function of the batches the harness sends: no
// clock, no randomness, no I/O, integer lamport math for money, and price
// ratios compared by cross-multiplication, so the two graded executions
// produce byte-identical action logs.

import {
  BPS,
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

export interface Params {
  // Chaser leg.
  chaserEnabled: boolean;
  /** Real SOL reserve that marks a coin as approaching completion. */
  chaserEnterRealSol: bigint;
  /** A crossing only counts this many slots after it is first seen. */
  chaserCrossFreshSlots: number;
  /** Never chase a coin older than this (slots since CreateEvent). */
  chaserMaxEntryAgeSlots: number;
  /** Skip the coin when its creator has sold. */
  chaserSkipCreatorSold: boolean;
  /** Entry also needs net buying over the flow window. */
  chaserNeedBuyFlow: boolean;
  chaserFlowWindowSlots: number;
  chaserStakeLamports: bigint;
  chaserMinBuyLamports: bigint;
  chaserTakeProfitBps: number;
  chaserStopLossBps: number;
  chaserTrailArmBps: number;
  chaserTrailBps: number;
  chaserMaxHoldSlots: number;
  chaserBuySlippageBps: number;
  // Sniper leg.
  sniperEnabled: boolean;
  sniperMaxEntryAgeSlots: number;
  sniperStakeLamports: bigint;
  sniperMinBuyLamports: bigint;
  sniperMinRealSol: bigint;
  sniperMaxRealSol: bigint;
  sniperMinCreatorBuy: bigint;
  sniperMaxCreatorBuy: bigint;
  sniperMinTrades: number;
  sniperMinBuyers: number;
  sniperMaxBuyers: number;
  sniperMaxSellRatioBps: number;
  sniperMaxBigSellBps: number;
  sniperMinRunupBps: number;
  sniperMaxRunupBps: number;
  sniperSkipCreatorSold: boolean;
  sniperFlowWindowSlots: number;
  sniperMinFlowLamports: bigint;
  sniperMinRecentBuyers: number;
  sniperTakeProfitBps: number;
  sniperStopLossBps: number;
  sniperTrailArmBps: number;
  sniperTrailBps: number;
  sniperMaxHoldSlots: number;
  sniperBuySlippageBps: number;
  /** Most entries per coin across both legs. */
  maxEntriesPerCoin: number;
  /** Slots to wait after an exit before the same coin may be bought again. */
  reentryCooldownSlots: number;
  // Guardrail pacing: keep fills and coins ahead of a prorated pace so the
  // run clears 20 coins with round trips of at least 0.01 SOL.
  paceTargetCoins: number;
  paceTargetFills: number;
  paceSeconds: number;
  probeSolLamports: bigint;
  maxProbePositions: number;
}

export const DEFAULT_PARAMS: Params = {
  chaserEnabled: true,
  chaserEnterRealSol: 20_000_000_000n,
  chaserCrossFreshSlots: 60,
  chaserMaxEntryAgeSlots: 1500,
  chaserSkipCreatorSold: true,
  chaserNeedBuyFlow: true,
  chaserFlowWindowSlots: 10,
  chaserStakeLamports: 200_000_000n,
  chaserMinBuyLamports: 10_000_000n,
  chaserTakeProfitBps: 2000,
  chaserStopLossBps: 4000,
  chaserTrailArmBps: 1500,
  chaserTrailBps: 1000,
  chaserMaxHoldSlots: 300,
  chaserBuySlippageBps: 500,
  sniperEnabled: true,
  sniperMaxEntryAgeSlots: 3,
  sniperStakeLamports: 100_000_000n,
  sniperMinBuyLamports: 5_000_000n,
  sniperMinRealSol: 5_000_000_000n,
  sniperMaxRealSol: 30_000_000_000n,
  sniperMinCreatorBuy: 0n,
  sniperMaxCreatorBuy: 2_500_000_000n,
  sniperMinTrades: 0,
  sniperMinBuyers: 0,
  sniperMaxBuyers: 2,
  sniperMaxSellRatioBps: 10_000,
  sniperMaxBigSellBps: 10_000,
  sniperMinRunupBps: 0,
  sniperMaxRunupBps: 1_000_000,
  sniperSkipCreatorSold: true,
  sniperFlowWindowSlots: 10,
  sniperMinFlowLamports: -1_000_000_000_000n,
  sniperMinRecentBuyers: 0,
  sniperTakeProfitBps: 1500,
  sniperStopLossBps: 4000,
  sniperTrailArmBps: 0,
  sniperTrailBps: 1000,
  sniperMaxHoldSlots: 30,
  sniperBuySlippageBps: 10_000,
  maxEntriesPerCoin: 1,
  reentryCooldownSlots: 600,
  paceTargetCoins: 25,
  paceTargetFills: 240,
  paceSeconds: 21_600,
  probeSolLamports: 10_000_000n,
  maxProbePositions: 1,
};

const CURVE_FEE_BPS = 125n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

/** What selling `tokens` against (vq, vt) pays after the curve fees. */
function liquidationValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const quote = (tokens * vq) / (vt + tokens);
  return quote - (quote * CURVE_FEE_BPS + BPS - 1n) / BPS;
}

interface TradeNote {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  vq: bigint;
  vt: bigint;
  realSol: bigint;
}

interface CoinBook {
  createdSlot: number;
  creator: string;
  devBuy: bigint;
  devSold: boolean;
  notes: TradeNote[];
  buyers: Set<string>;
  bought: bigint;
  soldByOthers: bigint;
  bigSellBps: bigint;
  lastTradeSlot: number;
  /** Slot the real reserve first crossed the chaser threshold, -1 if below. */
  crossedSlot: number;
  entries: number;
  lastExitSlot: number;
  done: boolean;
}

type Leg = 'chaser' | 'sniper';

interface OpenPosition {
  leg: Leg;
  openedSlot: number;
  txPaid: bigint;
  bestValue: bigint;
  filled: boolean;
}

export function createSprintBot(p: Params = DEFAULT_PARAMS): Bot {
  const books = new Map<Pubkey, CoinBook>();
  const open = new Map<Pubkey, OpenPosition>();
  /** Probe round trips: false while the buy is in flight, true while selling. */
  const probes = new Map<Pubkey, boolean>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;

  const bookFor = (mint: Pubkey): CoinBook => {
    let b = books.get(mint);
    if (b === undefined) {
      b = {
        createdSlot: -1,
        creator: '',
        devBuy: 0n,
        devSold: false,
        notes: [],
        buyers: new Set(),
        bought: 0n,
        soldByOthers: 0n,
        bigSellBps: 0n,
        lastTradeSlot: -1,
        crossedSlot: -1,
        entries: 0,
        lastExitSlot: -1_000_000_000,
        done: false,
      };
      books.set(mint, b);
    }
    return b;
  };

  /** Net lamports bought minus sold, and distinct non-creator buyers, over the last `window` slots. */
  const recentFlow = (b: CoinBook, now: number, window: number): { net: bigint; buyers: number } => {
    let net = 0n;
    const buyers = new Set<string>();
    for (let i = b.notes.length - 1; i >= 0; i--) {
      const n = b.notes[i]!;
      if (n.slot <= now - window) break;
      if (n.buy) {
        net += n.sol;
        if (n.user !== b.creator) buyers.add(n.user);
      } else {
        net -= n.sol;
      }
    }
    return { net, buyers: buyers.size };
  };

  /** Drop notes older than the longest lookback any rule needs. */
  const pruneNotes = (b: CoinBook, now: number): void => {
    const keepFrom = now - 2000;
    let cut = 0;
    while (cut < b.notes.length && b.notes[cut]!.slot <= keepFrom) cut++;
    if (cut > 0) b.notes.splice(0, cut);
  };

  const legTuning = (leg: Leg): {
    stake: bigint;
    minBuy: bigint;
    tp: number;
    sl: number;
    trailArm: number;
    trail: number;
    maxHold: number;
    slip: number;
  } => {
    if (leg === 'chaser') {
      return {
        stake: p.chaserStakeLamports,
        minBuy: p.chaserMinBuyLamports,
        tp: p.chaserTakeProfitBps,
        sl: p.chaserStopLossBps,
        trailArm: p.chaserTrailArmBps,
        trail: p.chaserTrailBps,
        maxHold: p.chaserMaxHoldSlots,
        slip: p.chaserBuySlippageBps,
      };
    }
    return {
      stake: p.sniperStakeLamports,
      minBuy: p.sniperMinBuyLamports,
      tp: p.sniperTakeProfitBps,
      sl: p.sniperStopLossBps,
      trailArm: p.sniperTrailArmBps,
      trail: p.sniperTrailBps,
      maxHold: p.sniperMaxHoldSlots,
      slip: p.sniperBuySlippageBps,
    };
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFee = state.txFeeLamports();
      const cap = state.hello.caps.max_orders_per_batch;
      const orders: OrderInput[] = [];

      // --- Fold the batch into the books. ---
      const touched = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          const b = bookFor(e.mint);
          b.createdSlot = e.slot;
          b.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const b = bookFor(e.mint);
          const sol = BigInt(e.sol_amount);
          const vq = BigInt(e.virtual_quote_reserves);
          const vt = BigInt(e.virtual_token_reserves);
          const realSol = BigInt(e.real_quote_reserves);
          b.notes.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, vq, vt, realSol });
          b.lastTradeSlot = e.slot;
          const isCreator = e.user === b.creator;
          if (e.is_buy) {
            b.bought += sol;
            if (isCreator && e.slot === b.createdSlot) b.devBuy += sol;
            else if (!isCreator) b.buyers.add(e.user);
          } else if (isCreator) {
            b.devSold = true;
          } else {
            b.soldByOthers += sol;
            const reserveBefore = realSol + sol;
            if (reserveBefore > 0n) {
              const bps = (sol * BPS) / reserveBefore;
              if (bps > b.bigSellBps) b.bigSellBps = bps;
            }
          }
          touched.add(e.mint);
        } else {
          const b = bookFor(e.mint);
          b.done = true;
        }
      }
      for (const mint of touched) {
        const b = books.get(mint)!;
        pruneNotes(b, now);
        // Track the chaser crossing from the live curve, not from one trade.
        const curve = state.curves.get(mint);
        if (curve !== undefined && !curve.complete) {
          if (curve.real_quote_reserves >= p.chaserEnterRealSol) {
            if (b.crossedSlot < 0) b.crossedSlot = now;
          } else {
            b.crossedSlot = -1;
          }
        }
      }

      // --- Fold fills: count our own, drop positions the harness closed. ---
      for (const f of batch.fills) {
        if (f.client_id.startsWith('_')) {
          const pos = open.get(f.mint);
          if (pos !== undefined) {
            open.delete(f.mint);
            const b = books.get(f.mint);
            if (b !== undefined) b.lastExitSlot = now;
          }
          probes.delete(f.mint);
          continue;
        }
        if (f.status === 'filled') {
          myFills++;
          myCoins.add(f.mint);
        }
        const pos = open.get(f.mint);
        if (pos !== undefined && f.status !== 'rejected') pos.txPaid += BigInt(f.tx_fee_lamports);
        if (f.side === 'buy' && f.status === 'filled' && pos === undefined) {
          // A buy landed for a coin we had no record of (defensive): track it
          // as a sniper leg so its exits still run.
          open.set(f.mint, { leg: 'sniper', openedSlot: f.slot, txPaid: BigInt(f.tx_fee_lamports), bestValue: 0n, filled: true });
        }
      }
      // A position that vanished without a harness close and with no pending
      // order is gone; forget it so the coin can be considered again.
      const pendingBuy = new Set<Pubkey>();
      const pendingSell = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        if (po.order.side === 'buy') pendingBuy.add(po.order.mint);
        else pendingSell.add(po.order.mint);
      }
      for (const mint of [...open.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) {
          open.delete(mint);
          const b = books.get(mint);
          if (b !== undefined) b.lastExitSlot = now;
        }
      }
      for (const mint of [...probes.keys()]) {
        if (!state.positions.has(mint) && !pendingBuy.has(mint) && !pendingSell.has(mint)) probes.delete(mint);
      }

      const marks = new Map<Pubkey, { vq: bigint; vt: bigint }>();
      for (const m of batch.marks) {
        marks.set(m.mint, { vq: BigInt(m.virtual_quote_reserves), vt: BigInt(m.virtual_token_reserves) });
      }
      const reservesOf = (mint: Pubkey): { vq: bigint; vt: bigint } | null => {
        const mk = marks.get(mint);
        if (mk !== undefined) return mk;
        const curve = state.curves.get(mint);
        if (curve === undefined) return null;
        return { vq: curve.virtual_quote_reserves, vt: curve.virtual_token_reserves };
      };

      // --- Exits first. ---
      for (const [mint, pos] of state.positions) {
        if (orders.length >= cap) break;
        if (pendingSell.has(mint) || probes.has(mint)) continue;
        const held = open.get(mint);
        if (held === undefined) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        const res = reservesOf(mint);
        if (res === null) continue;
        const tuning = legTuning(held.leg);
        const value = liquidationValue(pos.token_amount, res.vq, res.vt) - txFee;
        const basis = pos.cost_lamports + held.txPaid;
        held.filled = true;
        if (value > held.bestValue) held.bestValue = value;
        let exit = false;
        if (basis > 0n) {
          if (value * BPS >= basis * BigInt(10_000 + tuning.tp)) exit = true;
          if (!exit && value * BPS <= basis * BigInt(10_000 - tuning.sl)) exit = true;
          if (
            !exit &&
            tuning.trailArm > 0 &&
            held.bestValue * BPS >= basis * BigInt(10_000 + tuning.trailArm) &&
            value * BPS <= held.bestValue * BigInt(10_000 - tuning.trail)
          ) {
            exit = true;
          }
        }
        if (!exit && now - held.openedSlot >= tuning.maxHold) exit = true;
        if (!exit) {
          const b = books.get(mint);
          if (b !== undefined && b.devSold) exit = true;
          if (!exit && b !== undefined && now - b.lastTradeSlot >= 10_000) exit = true;
        }
        if (!exit) continue;
        // Send the sell but keep the open record: if the sell fails, the
        // position is still live and the next batch must try again. The
        // record is dropped only once the position is actually gone (the
        // fill fold or the cleanup below).
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // --- Probe round trips: sell the probe as soon as its buy has landed. ---
      for (const [mint, selling] of probes) {
        if (orders.length >= cap) break;
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) continue;
        if (curve === undefined || curve.complete || pendingBuy.has(mint)) continue;
        // A sell already in flight: wait for it. A sell that failed leaves
        // no pending order behind, so a probe marked selling with nothing
        // in flight is retried instead of being stuck.
        if (selling && pendingSell.has(mint)) continue;
        if (selling && !pendingSell.has(mint)) probes.set(mint, false);
        if (pendingSell.has(mint)) continue;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        probes.set(mint, true);
      }

      // --- Entries. ---
      let free = state.freeCashLamports() - txFee * BigInt(orders.length);
      let openSlots = state.hello.caps.max_open_positions - state.committedPositionCount();
      // Evaluate every known coin each batch (not only the ones that traded
      // in it): a young coin gets a decision on each of its first slots,
      // which keeps the entry count stable instead of depending on the
      // coin's own trade pattern.
      for (const [mint, b] of books) {
        if (orders.length >= cap) break;
        if (openSlots <= 0) break;
        if (b.done) continue;
        if (open.has(mint) || probes.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (b.entries >= p.maxEntriesPerCoin) continue;
        if (now - b.lastExitSlot < p.reentryCooldownSlots) continue;
        const age = b.createdSlot < 0 ? 1_000_000 : now - b.createdSlot;

        // Chaser leg: a fresh crossing of the real-reserve threshold.
        let leg: Leg | null = null;
        if (
          p.chaserEnabled &&
          b.crossedSlot >= 0 &&
          now - b.crossedSlot <= p.chaserCrossFreshSlots &&
          age <= p.chaserMaxEntryAgeSlots &&
          !(p.chaserSkipCreatorSold && b.devSold)
        ) {
          let flowOk = true;
          if (p.chaserNeedBuyFlow) {
            const flow = recentFlow(b, now, p.chaserFlowWindowSlots);
            flowOk = flow.net > 0n;
          }
          if (flowOk) leg = 'chaser';
        }

        // Sniper leg: a young launch that passes the rug screen.
        if (leg === null && p.sniperEnabled && age <= p.sniperMaxEntryAgeSlots) {
          if (b.devSold && p.sniperSkipCreatorSold) {
            b.done = true;
            continue;
          }
          const rq = curve.real_quote_reserves;
          if (rq < p.sniperMinRealSol || rq > p.sniperMaxRealSol) continue;
          if (b.devBuy < p.sniperMinCreatorBuy || b.devBuy > p.sniperMaxCreatorBuy) continue;
          if (b.notes.length < p.sniperMinTrades) continue;
          if (b.buyers.size < p.sniperMinBuyers || b.buyers.size > p.sniperMaxBuyers) continue;
          if (b.bought > 0n && b.soldByOthers * BPS > b.bought * BigInt(p.sniperMaxSellRatioBps)) continue;
          if (b.bigSellBps > BigInt(p.sniperMaxBigSellBps)) continue;
          const first = b.notes[0];
          if (first === undefined) continue;
          // Run-up of the last price over the create price, in bps.
          const runup = (reservesOf(mint)!.vq * first.vt * BPS) / (reservesOf(mint)!.vt * first.vq);
          if (runup < BigInt(p.sniperMinRunupBps) || runup > BigInt(p.sniperMaxRunupBps)) continue;
          const flow = recentFlow(b, now, p.sniperFlowWindowSlots);
          if (flow.net < p.sniperMinFlowLamports || flow.buyers < p.sniperMinRecentBuyers) continue;
          leg = 'sniper';
        }

        if (leg === null) {
          // A sniper candidate that aged out without qualifying is done.
          if (p.sniperEnabled && age > p.sniperMaxEntryAgeSlots && b.crossedSlot < 0) b.done = true;
          continue;
        }

        const tuning = legTuning(leg);
        const capLamports = state.maxBuyLamports(mint);
        let amount = tuning.stake < capLamports ? tuning.stake : capLamports;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < tuning.minBuy) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: tuning.slip });
        free -= amount + txFee;
        openSlots -= 1;
        b.entries += 1;
        open.set(mint, { leg, openedSlot: now, txPaid: 0n, bestValue: 0n, filled: false });
      }

      // --- Guardrail pacing: open a probe when fills or coins lag the pace. ---
      if (
        probes.size < p.maxProbePositions &&
        openSlots > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null
      ) {
        const elapsed = Math.min(p.paceSeconds, lastBlockTime - firstBlockTime);
        const pace = elapsed / p.paceSeconds;
        const needCoins = myCoins.size < Math.ceil(p.paceTargetCoins * pace);
        const needFills = myFills < Math.ceil(p.paceTargetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSolLamports * BPS) / BigInt(state.hello.caps.max_order_bps_of_real_reserve);
          for (const mint of touched) {
            if (orders.length >= cap || probes.size >= p.maxProbePositions) break;
            if (open.has(mint) || probes.has(mint) || pendingBuy.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < (minRq * 3n) / 2n) continue;
            if (free < p.probeSolLamports + 2n * txFee) break;
            orders.push({ side: 'buy', mint, quote_lamports: p.probeSolLamports, max_slippage_bps: p.sniperBuySlippageBps });
            probes.set(mint, false);
            free -= p.probeSolLamports + txFee;
            openSlots -= 1;
          }
        }
      }

      return orders;
    },
  };
}
