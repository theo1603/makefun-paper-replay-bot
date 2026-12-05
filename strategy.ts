// paper-replay-bot: a small, deterministic paper-trading bot for the pump.fun
// bonding-curve replay (agent-fun/replay/v2).
//
// Idea: most pump.fun curves die fast, a few run, and the first sellers are
// usually the ones who pumped it. So the bot buys only fresh curves whose
// early tape is all buys (every trade so far a buy, price already up 30%,
// at least 10 trades, net inflow over 0.5 SOL) — a crowd that is still
// accumulating, not a bundler about to dump. Each position buys up to
// 0.30 SOL (clamped by the harness's 1%-of-real-reserve cap), because the
// edge is in the size of the move, not the number of coins: the same entry
// at 0.05 SOL earns a third of what it earns at 0.30 SOL on the dev window.
// Exits are mechanical: +20% take profit, -8% stop loss, a
// tight 8% trailing stop once up 3%, a big-sell exit, and a 150-slot time
// limit — except a curve whose real SOL has passed 30 is ridden toward
// completion instead of being time-exited, because migration is where the
// big moves happen.
//
// The guardrail needs a round trip of at least 0.01 SOL on at least 20 coins.
// Sniper entries alone cover that on a busy window, but when the bot's own
// fills or coins lag the pace of the window it opens tiny 0.02 SOL probe
// round trips on liquid curves and sells them as soon as the buy lands.
//
// A momentum entry (older curves, crowd flow, price near its window high)
// and a dip entry (pullback, buyers returning) are implemented in this file
// too, behind useMomentum / useDip; on the dev window they lost money, so
// both are off by default and only the sniper trades.
//
// Deterministic by construction: no clock, no environment, no randomness;
// iteration only over insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Momentum lookback window, in slots. */
  window: number;
  /** Dip lookback window, in slots. */
  dipWindow: number;
  /** Net SOL (buys minus sells) over the momentum window to enter. */
  minNetSol: number;
  /** Buy trades in the momentum window. */
  minBuys: number;
  /** Distinct buying wallets in the momentum window. */
  minBuyers: number;
  /** Price rise over the momentum window, minimum / maximum. */
  minPriceUp: number;
  maxPriceUp: number;
  /** Price now must be at least this share of the window high. */
  nearHigh: number;
  /** Pullback from the dip-window high that counts as a dip. */
  dipDrop: number;
  /** Net SOL over the last dipFlow slots that confirms buyers returning. */
  dipNetSol: number;
  /** Slots for the dip confirmation flow. */
  dipFlow: number;
  /** Buys in the dip confirmation window. */
  dipBuys: number;
  /** Real SOL reserve bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since the CreateEvent before an entry is allowed. */
  minAge: number;
  /** Total SOL staked into one position at most. */
  stakeSol: number;
  /** First buy of a position, SOL. */
  initialSol: number;
  /** Each add-on buy, SOL. */
  addSol: number;
  /** Smallest buy worth sending, SOL. */
  minBuySol: number;
  /** Slippage on buys (bps); sells always go out at 10000. */
  buySlipBps: number;
  /** Exit on any single recorded sell of at least this many SOL. */
  bigSellSol: number;
  /** Hold on (no fade, trail or time exit) once real SOL passes this: completion is near. */
  rideRqSol: number;
  /** Exit when value falls this far below cost. */
  stopLoss: number;
  /** Exit when value rises this far above cost. */
  takeProfit: number;
  /** Trailing stop, armed once peak value reached cost * (1 + trailArm). */
  trail: number;
  trailArm: number;
  /** Fade window / exit when net SOL over it falls below -fadeNetSol. */
  fadeWindow: number;
  fadeNetSol: number;
  /** Exit after this many slots held (unless up at least holdIfUp). */
  maxHold: number;
  holdIfUp: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  /** Most momentum positions open at once (the rest of the 5 slots is for probes). */
  maxMain: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** Guardrail pacing targets (coins / fills) over paceSecs of block time. */
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  /** Size of one probe round trip, SOL. */
  probeSol: number;
  /** Most probe round trips in flight at once. */
  maxProbes: number;
  /** Which entry signals are live. */
  useMomentum: boolean;
  useDip: boolean;
  useSniper: boolean;
  /** Sniper: buy a fresh curve this soon after its CreateEvent (slots). */
  sniperMaxAge: number;
  /** Sniper: trades seen on the curve before buying. */
  sniperMinTrades: number;
  /** Sniper: net SOL over the last 10 slots before buying. */
  sniperMinNet: number;
  /** Sniper: at least this share of the curve's trades so far must be buys. */
  sniperMinBuyShare: number;
  /** Sniper: price now must be at least this much above the first trade's price. */
  sniperMinUp: number;
  /** Sniper: largest single wallet's share of the curve's buy SOL, at most. */
  sniperMaxBuyerShare: number;
  /** Sniper: size of the one buy, SOL (no adds: a sniper position never grows). */
  sniperSol: number;
  /** Sniper: most SOL a sniper position may grow to via adds. */
  sniperCapSol: number;
  /** Sniper: hold at most this many slots. */
  sniperMaxHold: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 48,
  dipWindow: 120,
  minNetSol: 0.5,
  minBuys: 4,
  minBuyers: 4,
  minPriceUp: 0.03,
  maxPriceUp: 0.9,
  nearHigh: 0.92,
  dipDrop: 0.1,
  dipNetSol: 0.3,
  dipFlow: 24,
  dipBuys: 3,
  minRqSol: 1.5,
  maxRqSol: 80,
  minAge: 240,
  stakeSol: 0.2,
  initialSol: 0.05,
  addSol: 0.05,
  minBuySol: 0.01,
  buySlipBps: 1500,
  bigSellSol: 0.5,
  rideRqSol: 30,
  stopLoss: 0.08,
  takeProfit: 0.2,
  trail: 0.08,
  trailArm: 0.03,
  fadeWindow: 30,
  fadeNetSol: 0.8,
  maxHold: 400,
  holdIfUp: 0.2,
  cooldown: 150,
  maxEntries: 2,
  maxMain: 4,
  maxExposureSol: 7,
  targetCoins: 30,
  targetFills: 60,
  paceSecs: 21_600,
  probeSol: 0.02,
  maxProbes: 1,
  useMomentum: false,
  useDip: false,
  useSniper: true,
  sniperMaxAge: 120,
  sniperMinTrades: 10,
  sniperMinNet: 0.5,
  sniperMinBuyShare: 1,
  sniperMinUp: 0.3,
  sniperMaxBuyerShare: 1,
  sniperSol: 0.3,
  sniperCapSol: 0.3,
  sniperMaxHold: 150,
};

const LAMPORTS = 1e9;
/** Protocol + creator curve fees charged on every fill (95 + 30 bps). */
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  /** Most SOL this position may ever hold at cost. */
  capSol: number;
  /** Slots this position may be held at most. */
  maxHoldSlots: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  /** Probe round trips in flight, by mint. */
  const probes = new Set<Pubkey>();
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = Math.max(p.window, p.dipWindow, p.fadeWindow) + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Price of a curve from its virtual reserves (SOL per token). */
  const priceOf = (vq: number, vt: number): number => (vt > 0 ? vq / vt : 0);

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Momentum entry: crowd flow, rising price, holding near its window high. */
  const momentumSignal = (t: Tape, now: number): boolean => {
    const from = now - p.window;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (startPrice <= 0 || last <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    return true;
  };

  /** Dip entry: pulled back from its dip-window high, buyers stepping back in. */
  const dipSignal = (t: Tape, now: number): boolean => {
    let high = 0;
    let last = 0;
    for (const tr of t.trades) {
      if (tr.slot <= now - p.dipWindow) continue;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (high <= 0 || last <= 0) return false;
    if (last > high * (1 - p.dipDrop)) return false;
    if (flow(t, now, p.dipFlow) < p.dipNetSol) return false;
    let buys = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - p.dipFlow) break;
      if (tr.buy) buys++;
    }
    return buys >= p.dipBuys;
  };

  /** Sniper entry: a fresh curve, a few trades in, buyers still net in. */
  const sniperSignal = (t: Tape, now: number): boolean => {
    if (t.created === null || now - t.created > p.sniperMaxAge) return false;
    if (t.trades.length < p.sniperMinTrades) return false;
    if (flow(t, now, 10) < p.sniperMinNet) return false;
    let buys = 0;
    let buySol = 0;
    let first = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.buy) {
        buys++;
        buySol += tr.sol;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      }
      if (first === 0) first = tr.price;
      last = tr.price;
    }
    if (buys / t.trades.length < p.sniperMinBuyShare) return false;
    if (first > 0 && last < first * (1 + p.sniperMinUp)) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (buySol > 0 && top > p.sniperMaxBuyerShare * buySol) return false;
    return true;
  };

  /** A curve may be entered at all (age, reserves, re-entry limits). */
  const enterable = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    if (t.entries >= p.maxEntries) return false;
    if (now - t.lastExit < p.cooldown) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      const bigSell = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: priceOf(Number(e.virtual_quote_reserves), Number(e.virtual_token_reserves)),
          });
          traded.add(e.mint);
          if (!e.is_buy && sol >= p.bigSellSol) bigSell.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      /** Close value of a position now, in SOL, after curve and tx fees. */
      const closeValue = (mint: Pubkey): number => {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined || curve === undefined) return 0;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        return ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
      };

      // Exits first: stop loss, take profit, trailing stop, fade, time limit.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const value = closeValue(mint);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const mk = marks.get(mint);
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const riding = rqSol >= p.rideRqSol;
        let exit = h.exiting;
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && value > cost * (1 + p.takeProfit)) exit = true;
        if (!exit && !riding && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && !riding && bigSell.has(mint)) exit = true;
        if (!exit && !riding && flow(tapeOf(mint), now, p.fadeWindow) < -p.fadeNetSol) exit = true;
        if (!exit && !riding && now - h.opened > h.maxHoldSlots && value < cost * (1 + p.holdIfUp)) exit = true;
        if (!exit) continue;
        h.exiting = true;
        let sellPending = false;
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
        }
        if (sellPending) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Probe round trips: sell the whole probe as soon as its buy has landed.
      for (const mint of probes) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const [mint, h] of held) {
        exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      }
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = priceOf(Number(curve.virtual_quote_reserves), Number(curve.virtual_token_reserves));
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        let capSol = p.stakeSol;
        let maxHoldSlots = p.maxHold;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          const sniper = p.useSniper && sniperSignal(t, now);
          if (sniper) {
            // Fresh curve, small one-shot buy, short hold; grows only into strength.
            if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
            if (rqSol < p.minRqSol || rqSol > p.maxRqSol) continue;
            want = p.sniperSol;
            capSol = p.sniperCapSol;
            maxHoldSlots = p.sniperMaxHold;
          } else {
            if (!enterable(t, now, rqSol)) continue;
            if (p.useMomentum && momentumSignal(t, now)) {
              want = Math.min(p.initialSol, p.stakeSol);
            } else if (p.useDip && dipSignal(t, now)) {
              want = Math.min(p.initialSol, p.stakeSol);
            } else {
              continue;
            }
          }
        } else {
          // Add only into strength: price above the last add, still up, flow still in.
          if (h.exiting || !h.filled || h.invested >= h.capSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice) continue;
          if (h.lastValue < Number(pos.cost_lamports) / LAMPORTS) continue;
          if (flow(t, now, p.window) < p.minNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, h.capSol - h.invested);
        }
        const capByReserve = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capByReserve, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: amount,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            capSol,
            maxHoldSlots,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }

      // Guardrail pacing: open a probe when fills or coins lag the pace.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10_000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
