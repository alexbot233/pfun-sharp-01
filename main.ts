/*
 * ===========================================================================
 * make.fun — pump.fun six-hour paper sprint bot (agent-fun/replay/v2)
 * ===========================================================================
 *
 * Entry point : main.ts, run directly by Node 22 (`node /bot/main.ts`).
 * Dependencies: none beyond the vendored wire shim ./vendor/makefun-bot.ts,
 *               which is the official kit file copied unchanged. The shim owns
 *               stdin/stdout: it reads hello/batch/done lines and writes one
 *               JSON reply per batch.
 * Callbacks   : we implement only onBatch. The shim already folded the batch
 *               into `state` (account, positions, curves, pending orders), so
 *               the strategy just reads that view and returns order inputs.
 *
 * The whole program is a pure, replay-driven state machine. There is no clock,
 * no randomness, no environment lookup and no network or file access, so two
 * runs over the same stream emit identical action logs.
 *
 * ---------------------------------------------------------------------------
 * 1. WHAT "WINNING" MEANS HERE
 * ---------------------------------------------------------------------------
 * Net PnL is the final paper balance minus the 10 SOL starting balance, after
 * every modeled cost. Costs are not decorative: each order pays a 5,000 lamport
 * base fee plus a 100,000 lamport priority fee, trades carry roughly 95 bps of
 * protocol/creator charges, and about 2% of transactions fail while still
 * costing their fees. Resting on cash is therefore a real competitor, and a
 * low-quality round trip can easily destroy value.
 *
 * The scoring rules also require substance, not just profit:
 *   - at least 20 different mints must each show a completed round trip whose
 *     buy leg is at least 0.01 SOL, and peak drawdown must stay within 50%;
 *   - entries below that bar rank under every entry that clears it;
 *   - a positive net PnL is still required to beat cash.
 *
 * ---------------------------------------------------------------------------
 * 2. MARKET GUARDRAILS
 * ---------------------------------------------------------------------------
 * The harness enforces:
 *   - 10 SOL of non-leveraged, long-only paper capital;
 *   - at most 5 open positions (held mints plus mints with a buy in flight);
 *   - a single reply may contain at most 16 orders;
 *   - on any one mint, the buys decided in one reply may together spend at most
 *     1% of that mint's real SOL reserve (100 bps); state.maxBuyLamports(mint)
 *     already expresses this ceiling for the current batch;
 *   - fills are delayed by two slots (a decision on slot s executes at s+2);
 *   - the SDK exposes free cash net of pending orders, so sizing against
 *     freeCashLamports() avoids over-committing before fills land.
 *
 * ---------------------------------------------------------------------------
 * 3. TWO-PHASE PLAN
 * ---------------------------------------------------------------------------
 * Phase A — collect the required 20 distinct round trips.
 *   Small fixed 0.012 SOL buy tickets, one per mint, on a permissive but sane
 *   filter. A mint is never revisited during this phase, which guarantees the
 *   round trips belong to different coins. The buy budget here is 24 orders so
 *   a handful of rejects still leaves room to reach 20. Every guardrail leg is
 *   pushed out quickly (aged past 25 slots, up 2%, or down 5%) so the round trip
 *   is recorded without lingering exposure.
 *
 * Phase B — stop collecting and start selecting.
 *   Once 20 trips are booked, only strong, fresh order-flow signatures qualify.
 *   Mints that already completed a trip are skipped, the entry gates are much
 *   stricter, and the best few candidates per batch are ranked and bought.
 *
 * In both phases the per-batch order sequence is sells first, then buys: exits
 * free capital and slots without needing to predict fill timing, and sales are
 * never blocked by a simultaneous entry.
 *
 * ---------------------------------------------------------------------------
 * 4. EXIT POLICY
 * ---------------------------------------------------------------------------
 * Positions are monitored every batch. A full exit is emitted when any of the
 * following holds (evaluated in this order):
 *   - estimated value reaches +800 bps over cost                       (take profit)
 *   - after the peak cleared +800 bps, value gives back 350 bps        (trailing)
 *   - estimated value is -700 bps or worse                             (stop loss)
 *   - the mint has seen no trade for 3,500 slots                       (stale)
 *   - the position has been open for 9,000 slots                       (time)
 *   - real reserve dropped below half of a peak above 4 SOL            (curve drain)
 *   - recent sells exceed twice recent buys and 0.5 SOL                (flow reversal)
 * A six-slot settling window after entry suppresses premature sells. The
 * guardrail phase adds its forced quick-exit rule described in section 3.
 *
 * Value is estimated with the constant-product invariant on the latest virtual
 * reserves. The estimate excludes fees and slippage, which is intentionally a
 * little optimistic and therefore safe on exit decisions. Sells and buys both
 * carry 1200 bps of maximum slippage.
 *
 * ---------------------------------------------------------------------------
 * 5. PER-MINT TELEMETRY
 * ---------------------------------------------------------------------------
 * An insertion-ordered Map holds one record per mint. Each record tracks:
 *   - last trade slot, total trades, buy/sell counts;
 *   - lifetime buy and sell SOL volume;
 *   - a 500-slot rolling window of buy and sell SOL flow;
 *   - latest virtual quote/token reserves and real quote reserve;
 *   - the highest real reserve observed;
 *   - the current and previous exponential moving average of price.
 * Price is an integer proxy: virtualQuote * 1e18 / virtualToken. The EMA keeps
 * four parts of the old value and one part of the new price, and emaPrior is
 * the value the EMA held before the most recent update, giving a one-step
 * momentum reading.
 *
 * A second Map tracks what we have done on a mint: entry slot, entry cost,
 * whether it was ever bought, whether its round trip completed, and the highest
 * estimated value seen while held.
 *
 * ---------------------------------------------------------------------------
 * 6. ENTRY GATES
 * ---------------------------------------------------------------------------
 * Guardrail phase (loose, for coverage):
 *   valid reserves, >= 4 trades, >= 2 buys, real reserve >= 1.2 SOL,
 *   last trade within 2,000 slots, not a clear net drain
 *   (buyVolume*100 >= sellVolume*90 when buyVolume > 0), no extreme recent
 *   sell dominance, and the EMA not down by more than 10%.
 *
 * Selective phase (strict, for profit):
 *   valid reserves, >= 8 trades, >= 4 buys and >= 1 sell,
 *   lifetime inflow buyVolume*100 >= sellVolume*120,
 *   recent inflow flowBuy*100 >= flowSell*130,
 *   real reserve >= 2 SOL, last trade within 800 slots,
 *   EMA rising by at least 1%, no post-peak drain from a >6 SOL peak,
 *   lifetime buyVolume >= 1.5 SOL, recent flowBuy >= 0.2 SOL.
 *
 * ---------------------------------------------------------------------------
 * 7. RANKING
 * ---------------------------------------------------------------------------
 * Every eligible candidate receives:
 *   rank = (buyVolume-sellVolume)/1e9 * 0.4
 *        + (flowBuy-flowSell)/1e9     * 2.0
 *        + min(trades, 300)           * 0.015
 *        + (emaNow/emaPrior - 1)      * 250
 *        + min(realQuote/1e9, 30)     * 0.05
 *        + recentBuy/RecentSell ratio * 0.8
 * In the selective phase only, add +2 when recent net flow exceeds 0.5 SOL,
 * +2 when momentum exceeds 1.03, and +1 when the real reserve exceeds 5 SOL.
 * Shortlists are sorted by rank descending and then by mint address ascending,
 * which makes ties fully deterministic.
 *
 * ---------------------------------------------------------------------------
 * 8. TICKET SIZING
 * ---------------------------------------------------------------------------
 * Guardrail phase always uses the fixed 0.012 SOL ticket.
 * Selective phase starts at 0.10 SOL, moves to 0.14 SOL above rank 8, and to
 * 0.20 SOL above rank 15. It is then capped in three ways: by the mint's 1% of
 * real reserve (state.maxBuyLamports), by half of free cash above a 0.15 SOL
 * working buffer, and finally by a 95% haircut of the reserve ceiling to keep a
 * little room against rounding and edge rejects. No buy below 0.01 SOL is sent,
 * so every guardrail leg remains a qualifying round trip. At most 40 buy orders
 * are issued across the whole run.
 *
 * ---------------------------------------------------------------------------
 * 9. DETERMINISM CHECKLIST
 * ---------------------------------------------------------------------------
 *   - no Date, Math.random, process.env, network or filesystem access;
 *   - money and reserve arithmetic is all BigInt; Number appears only in the
 *     ranking formula and the counts it compares;
 *   - Map iteration stays insertion-ordered, and candidate sorting uses an
 *     explicit total-order comparator;
 *   - SDK batch objects are read, never mutated;
 *   - replies stay far below 16 orders and obey the 5-position cap by counting
 *     the slots we commit within the current reply.
 */

import { runBot, LAMPORTS_PER_SOL, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const SOL = LAMPORTS_PER_SOL; // 1_000_000_000n lamports

// --- budgets and ticket sizes ---------------------------------------------
const MIN_ROUND_TRIP_BUY = 10_000_000n; // 0.010 SOL: smallest qualifying leg
const GUARDRAIL_TICKET = 12_000_000n; // 0.012 SOL fixed coverage ticket
const SELECTIVE_CEILING = 200_000_000n; // 0.20 SOL top conviction ticket
const SELECTIVE_RESERVE_FLOOR = 2_000_000_000n; // 2 SOL minimum real reserve
const REQUIRED_TRIPS = 20; // distinct round trips demanded by the rules
const BUY_ORDER_BUDGET = 40; // lifetime cap on buy orders
const GUARDRAIL_ORDER_BUDGET = 24; // guardrail buy budget, with reject headroom
const MIN_TRADES_FOR_SELECTIVE = 10;

// --- exits -----------------------------------------------------------------
const PROFIT_TARGET_BPS = 800n; // +8% of position value
const LOSS_CUT_BPS = 1400n; // -14%
const TRAIL_TRIGGER_BPS = 800n; // arm the trail after +8%
const TRAIL_DROP_BPS = 350n; // fire after giving back 3.5% from the peak
const MAX_LIFETIME_SLOTS = 9000; // time-based exit
const QUIET_EXIT_SLOTS = 3500; // stale exit
const ENTRY_SETTLE_SLOTS = 6; // minimum hold before an ordinary sell

// --- order / bookkeeping constants ----------------------------------------
const SLIPPAGE_BPS = 1600; // both sides
const FLOW_WINDOW = 500; // rolling flow window in slots
const PRICE_ONE = 1_000_000_000_000_000_000n; // 1e18 fixed-point price scale
const GUARDRAIL_CASH_CUSHION = 50_000_000n;
const SELECTIVE_CASH_CUSHION = 300_000_000n;

// --- internal shapes -------------------------------------------------------

type CoinStats = {
  mint: string;
  lastTradeSlot: number;
  trades: number;
  buys: number;
  sells: number;
  buyVolume: bigint;
  sellVolume: bigint;
  vQuote: bigint;
  vToken: bigint;
  realQuote: bigint;
  realPeak: bigint;
  emaNow: bigint;
  emaPrior: bigint;
  flowBuy: bigint;
  flowSell: bigint;
  windowSlot: number;
};

type TradePlan = {
  entrySlot: number;
  entryCost: bigint;
  everBought: boolean;
  tripDone: boolean;
  peakValue: bigint;
};

type ExitVerdict = { leave: boolean; why: string };

type ScoredCoin = { mint: string; rank: number; ceiling: bigint };

// --- module state ----------------------------------------------------------

const book = new Map<string, CoinStats>();
const history = new Map<string, TradePlan>();
let completedTrips = 0;
let buyFillsSeen = 0; // recorded for symmetry with the fill stream
let buyOrdersIssued = 0;

// --- primitive helpers -----------------------------------------------------

function scaledPrice(vQuote: bigint, vToken: bigint): bigint {
  if (vToken <= 0n) return 0n;
  return (vQuote * PRICE_ONE) / vToken;
}

function ensureCoin(mint: string, slot: number): CoinStats {
  let coin = book.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      lastTradeSlot: slot,
      trades: 0,
      buys: 0,
      sells: 0,
      buyVolume: 0n,
      sellVolume: 0n,
      vQuote: 0n,
      vToken: 0n,
      realQuote: 0n,
      realPeak: 0n,
      emaNow: 0n,
      emaPrior: 0n,
      flowBuy: 0n,
      flowSell: 0n,
      windowSlot: slot,
    };
    book.set(mint, coin);
  }
  return coin;
}

function rollFlowWindow(coin: CoinStats, slot: number): void {
  if (slot - coin.windowSlot > FLOW_WINDOW) {
    coin.flowBuy = 0n;
    coin.flowSell = 0n;
    coin.windowSlot = slot;
  }
}

// --- event ingestion -------------------------------------------------------

function ingestCreation(event: any): void {
  const coin = ensureCoin(event.mint, event.slot);
  coin.vQuote = BigInt(event.virtual_quote_reserves ?? event.virtual_sol_reserves ?? '0');
  coin.vToken = BigInt(event.virtual_token_reserves ?? '0');
  coin.realQuote = 0n;
  const price = scaledPrice(coin.vQuote, coin.vToken);
  if (price > 0n && coin.emaNow === 0n) {
    coin.emaNow = price;
    coin.emaPrior = price;
  }
}

function ingestTrade(event: any): void {
  const coin = ensureCoin(event.mint, event.slot);
  rollFlowWindow(coin, event.slot);
  coin.lastTradeSlot = event.slot;
  coin.trades += 1;

  const amount = BigInt(event.quote_amount ?? event.sol_amount ?? '0');
  if (event.is_buy) {
    coin.buys += 1;
    coin.buyVolume += amount;
    coin.flowBuy += amount;
  } else {
    coin.sells += 1;
    coin.sellVolume += amount;
    coin.flowSell += amount;
  }

  coin.vQuote = BigInt(event.virtual_quote_reserves ?? event.virtual_sol_reserves ?? '0');
  coin.vToken = BigInt(event.virtual_token_reserves ?? '0');
  coin.realQuote = BigInt(event.real_quote_reserves ?? event.real_sol_reserves ?? '0');
  if (coin.realQuote > coin.realPeak) coin.realPeak = coin.realQuote;

  const price = scaledPrice(coin.vQuote, coin.vToken);
  if (price > 0n) {
    coin.emaPrior = coin.emaNow === 0n ? price : coin.emaNow;
    coin.emaNow = coin.emaNow === 0n ? price : (coin.emaNow * 4n + price) / 5n;
  }
}

function ingestMark(mark: any): void {
  const coin = ensureCoin(mark.mint, 0);
  const vQuote = BigInt(mark.virtual_quote_reserves ?? '0');
  const vToken = BigInt(mark.virtual_token_reserves ?? '0');
  const realQuote = BigInt(mark.real_quote_reserves ?? '0');
  if (vQuote > 0n && vToken > 0n) {
    coin.vQuote = vQuote;
    coin.vToken = vToken;
    coin.realQuote = realQuote;
    if (realQuote > coin.realPeak) coin.realPeak = realQuote;
  }
}

// --- valuation -------------------------------------------------------------

function liquidationValue(tokenAmount: bigint, coin: CoinStats): bigint {
  if (coin.vQuote <= 0n || coin.vToken <= 0n || tokenAmount <= 0n) return 0n;
  const invariant = coin.vQuote * coin.vToken;
  const nextToken = coin.vToken + tokenAmount;
  const nextQuote = invariant / nextToken;
  const proceeds = coin.vQuote - nextQuote;
  return proceeds > 0n ? proceeds : 0n;
}

// --- eligibility -----------------------------------------------------------

function guardrailEligible(coin: CoinStats, slot: number): boolean {
  if (coin.vQuote <= 0n || coin.vToken <= 0n) return false;
  if (coin.trades < 4) return false;
  if (coin.buys < 2) return false;
  if (coin.realQuote < 1_200_000_000n) return false;
  if (slot - coin.lastTradeSlot > 2000) return false;
  if (coin.buyVolume > 0n && coin.buyVolume * 100n < coin.sellVolume * 90n) return false;
  if (coin.flowSell > coin.flowBuy * 3n && coin.flowSell > 300_000_000n) return false;
  if (coin.emaPrior > 0n && coin.emaNow * 100n < coin.emaPrior * 90n) return false;
  return true;
}

function selectiveEligible(coin: CoinStats, slot: number): boolean {
  if (coin.vQuote <= 0n || coin.vToken <= 0n) return false;
  if (coin.trades < MIN_TRADES_FOR_SELECTIVE) return false;
  if (coin.buys < 4 || coin.sells < 1) return false;
  if (coin.buyVolume * 100n < coin.sellVolume * 120n) return false;
  if (coin.flowBuy * 100n < coin.flowSell * 130n) return false;
  if (coin.realQuote < SELECTIVE_RESERVE_FLOOR) return false;
  if (slot - coin.lastTradeSlot > 800) return false;
  if (coin.emaNow === 0n || coin.emaPrior === 0n) return false;
  if (coin.emaNow * 100n < coin.emaPrior * 101n) return false;
  if (coin.realPeak > 6_000_000_000n && coin.realQuote * 4n < coin.realPeak * 2n) return false;
  if (coin.buyVolume < 1_500_000_000n) return false;
  if (coin.flowBuy < 200_000_000n) return false;
  return true;
}

// --- ranking ---------------------------------------------------------------

function convictionScore(coin: CoinStats, guardrailPhase: boolean): number {
  const netSol = Number(coin.buyVolume - coin.sellVolume) / 1e9;
  const recentSol = Number(coin.flowBuy - coin.flowSell) / 1e9;
  const activity = Math.min(coin.trades, 300);
  const thrust = coin.emaPrior > 0n ? Number(coin.emaNow) / Number(coin.emaPrior) : 1;
  const reservePart = Math.min(Number(coin.realQuote) / 1e9, 30);
  const flowRatio = coin.flowSell > 0n
    ? Number(coin.flowBuy) / Number(coin.flowSell)
    : (coin.flowBuy > 0n ? 3 : 0);

  let rank = netSol * 0.4
    + recentSol * 2.0
    + activity * 0.015
    + (thrust - 1) * 250
    + reservePart * 0.05
    + flowRatio * 0.8;

  if (!guardrailPhase) {
    if (recentSol > 0.5) rank += 2;
    if (thrust > 1.03) rank += 2;
    if (coin.realQuote > 5_000_000_000n) rank += 1;
  }

  return rank;
}

// --- sizing ----------------------------------------------------------------

function ticketSize(rank: number, ceiling: bigint, free: bigint, guardrailPhase: boolean): bigint {
  let spend = GUARDRAIL_TICKET;

  if (!guardrailPhase) {
    spend = 100_000_000n;
    if (rank > 8) spend = 140_000_000n;
    if (rank > 15) spend = SELECTIVE_CEILING;

    // Never put more than half of the cash above a small working buffer at risk.
    const cashBound = free > 200_000_000n ? (free - 150_000_000n) / 2n : 0n;
    if (cashBound > 0n && spend > cashBound) spend = cashBound;
  }

  if (spend > ceiling) spend = ceiling;
  if (ceiling > 0n && spend * 100n > ceiling * 95n) spend = (ceiling * 95n) / 100n;
  return spend;
}

// --- exits -----------------------------------------------------------------

function exitVerdict(
  mint: string,
  holding: { token_amount: bigint; cost_lamports: bigint },
  slot: number,
): ExitVerdict {
  const coin = book.get(mint);
  const plan = history.get(mint);
  if (coin === undefined) return { leave: true, why: 'unknown-coin' };

  const tokens = holding.token_amount;
  if (tokens <= 0n) return { leave: false, why: '' };

  const value = liquidationValue(tokens, coin);
  if (plan !== undefined && value > plan.peakValue) plan.peakValue = value;

  const cost = holding.cost_lamports;
  if (cost > 0n) {
    const gainBps = ((value - cost) * 10_000n) / cost;
    if (gainBps >= PROFIT_TARGET_BPS) return { leave: true, why: 'profit-target' };

    if (plan !== undefined && plan.peakValue > 0n) {
      const peakBps = ((plan.peakValue - cost) * 10_000n) / cost;
      if (peakBps >= TRAIL_TRIGGER_BPS) {
        const giveback = ((plan.peakValue - value) * 10_000n) / plan.peakValue;
        if (giveback >= TRAIL_DROP_BPS) return { leave: true, why: 'trail-stop' };
      }
    }

    if (gainBps <= -LOSS_CUT_BPS) return { leave: true, why: 'loss-cut' };
  }

  if (slot - coin.lastTradeSlot > QUIET_EXIT_SLOTS) return { leave: true, why: 'quiet' };
  if (plan !== undefined && slot - plan.entrySlot > MAX_LIFETIME_SLOTS) return { leave: true, why: 'lifetime' };
  if (coin.realPeak > 4_000_000_000n && coin.realQuote * 4n < coin.realPeak * 2n) {
    return { leave: true, why: 'curve-drain' };
  }
  if (coin.flowSell > coin.flowBuy * 2n && coin.flowSell > 500_000_000n) {
    return { leave: true, why: 'flow-reversal' };
  }

  return { leave: false, why: '' };
}

function forcedGuardrailExit(
  mint: string,
  holding: { token_amount: bigint },
  slot: number,
  plan: TradePlan | undefined,
): boolean {
  if (plan === undefined) return false;
  if (!plan.everBought || plan.tripDone) return false;
  if (plan.entryCost < MIN_ROUND_TRIP_BUY) return false;

  const held = slot - plan.entrySlot;
  const coin = book.get(mint);
  if (coin === undefined) return held > 25;

  const value = liquidationValue(holding.token_amount, coin);
  const pnlBps = plan.entryCost > 0n ? ((value - plan.entryCost) * 10_000n) / plan.entryCost : 0n;
  return held > 25 || pnlBps >= 200n || pnlBps <= -500n;
}

// --- bot -------------------------------------------------------------------

await runBot({
  onBatch(state, batch) {
    // 1. Learn from this slot's chain events.
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        ingestCreation(event);
      } else if (event.event === 'TradeEvent') {
        ingestTrade(event);
      }
      // CompleteEvent needs no extra bookkeeping; the shim marks the curve.
    }

    // 2. Refresh reserves for mints we hold or have orders in flight for.
    for (const mark of batch.marks) ingestMark(mark);

    // 3. Fold in resolved orders to track guardrail round trips.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;

      if (fill.side === 'buy') {
        buyFillsSeen += 1;
        const prior = history.get(fill.mint);
        const plan: TradePlan = prior ?? {
          entrySlot: fill.decided_slot,
          entryCost: 0n,
          everBought: false,
          tripDone: false,
          peakValue: 0n,
        };
        plan.everBought = true;
        plan.entryCost = BigInt(fill.quote_lamports);
        plan.entrySlot = fill.decided_slot;
        plan.peakValue = BigInt(fill.quote_lamports);
        history.set(fill.mint, plan);
      } else if (fill.side === 'sell') {
        const plan = history.get(fill.mint);
        if (
          plan !== undefined
          && plan.everBought
          && !plan.tripDone
          && plan.entryCost >= MIN_ROUND_TRIP_BUY
        ) {
          plan.tripDone = true;
          completedTrips += 1;
        }
      }
    }

    // 4. Decide this batch's orders: exits first, then entries.
    const orders: (BuyInput | SellInput)[] = [];
    const caps = state.hello.caps;
    const perOrderFee = state.txFeeLamports();
    let freeCash = state.freeCashLamports();
    let freeSlots = caps.max_open_positions - state.committedPositionCount();
    const guardrailPhase = completedTrips < REQUIRED_TRIPS;

    // 4a. Exit pass.
    for (const [mint, holding] of state.positions) {
      if (orders.length >= caps.max_orders_per_batch) break;

      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;

      const plan = history.get(mint);
      if (plan !== undefined && batch.slot - plan.entrySlot < ENTRY_SETTLE_SLOTS) continue;

      let sellQueued = false;
      for (const pending of state.pending.values()) {
        if (pending.order.side === 'sell' && pending.order.mint === mint) {
          sellQueued = true;
          break;
        }
      }
      if (sellQueued) continue;

      const verdict = exitVerdict(mint, holding, batch.slot);
      const force = guardrailPhase
        ? forcedGuardrailExit(mint, holding, batch.slot, plan)
        : false;

      if (verdict.leave || force) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: SLIPPAGE_BPS,
        });
        // The slot frees only when this sell fills; do not add to freeSlots here.
      }
    }

    // 4b. Entry pass.
    if (orders.length < caps.max_orders_per_batch && freeSlots > 0) {
      const orderBudget = guardrailPhase ? GUARDRAIL_ORDER_BUDGET : BUY_ORDER_BUDGET;

      if (buyOrdersIssued < orderBudget) {
        const shortlist: ScoredCoin[] = [];

        for (const [mint, coin] of book) {
          if (state.positions.has(mint)) continue;

          let buyQueued = false;
          for (const pending of state.pending.values()) {
            if (pending.order.side === 'buy' && pending.order.mint === mint) {
              buyQueued = true;
              break;
            }
          }
          if (buyQueued) continue;

          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (!guardrailPhase && !selectiveEligible(coin, batch.slot)) continue;
          if (guardrailPhase && !guardrailEligible(coin, batch.slot)) continue;

          const seen = history.get(mint);
          // Guardrail coverage needs distinct mints; selective mode avoids repeats.
          if (guardrailPhase && seen !== undefined && seen.everBought) continue;
          if (!guardrailPhase && seen !== undefined && seen.tripDone) continue;

          const ceiling = state.maxBuyLamports(mint);
          if (ceiling < MIN_ROUND_TRIP_BUY) continue;

          shortlist.push({
            mint,
            rank: convictionScore(coin, guardrailPhase),
            ceiling,
          });
        }

        shortlist.sort((left, right) => {
          if (right.rank !== left.rank) return right.rank - left.rank;
          return left.mint < right.mint ? -1 : left.mint > right.mint ? 1 : 0;
        });

        for (const pick of shortlist) {
          if (orders.length >= caps.max_orders_per_batch) break;
          if (freeSlots <= 0) break;
          if (buyOrdersIssued >= orderBudget) break;

          const spend = ticketSize(pick.rank, pick.ceiling, freeCash, guardrailPhase);
          if (spend < MIN_ROUND_TRIP_BUY) continue;
          if (freeCash < spend + perOrderFee) continue;

          const cushion = guardrailPhase ? GUARDRAIL_CASH_CUSHION : SELECTIVE_CASH_CUSHION;
          const afterSpend = freeCash - (spend + perOrderFee);
          if (!guardrailPhase && afterSpend < cushion) continue;
          if (guardrailPhase && afterSpend < cushion && completedTrips >= REQUIRED_TRIPS) continue;

          orders.push({
            side: 'buy',
            mint: pick.mint,
            quote_lamports: spend,
            max_slippage_bps: SLIPPAGE_BPS,
          });
          freeCash -= spend + perOrderFee;
          freeSlots -= 1;
          buyOrdersIssued += 1;
        }
      }
    }

    return orders;
  },
});
