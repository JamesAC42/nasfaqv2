"use client";

import Link from "next/link";
import { OrderAllowanceMeter } from "@/app/components/trade/order-allowance";
import { ArtSlot } from "@/app/components/common/art-slot";
import { BuybackPill } from "@/app/components/common/buyback-badge";
import { BuybackMeter } from "@/app/components/common/buyback-meter";
import { untilText } from "@/app/components/market/dividends-tab";
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { FaMinus, FaPlus } from "react-icons/fa6";
import { userNeedsEmailVerification } from "@/app/components/common/verification-required-notice";
import { apiFetch } from "@/app/lib/api";
import { pctLabel, planOf, useBuybackSpotlight } from "@/app/lib/buyback";
import { buybackSell, yourOfferShares } from "@/app/lib/buyback-plan.mjs";
import { getMarketClock, ORDER_BATCH_MS } from "@/app/lib/market-clock";
import { useTimeFormat } from "@/app/lib/use-display-time";
import { money } from "@/app/lib/time";
import { buildTradeConfirmation, getTradeFailureNotice, type TradeConfirmation, type TradeExecutionResult, type TradeFailureNotice, type TradeSide } from "@/app/lib/trade";
import { BIG_ORDER_SLIP, FEE_RATE, fillPrice, maxBuyShares, maxSellShares, orderTotals, saleFeeShares, slippageFraction, stepShares } from "@/app/lib/trade-estimate.mjs";
import { useFeature } from "@/app/lib/features";
import { supplyNow, type SupplyNow } from "@/app/lib/supply-hold";
import { useQueuedBuys } from "@/app/lib/queued-buys";
import type { MarketAsset } from "@/app/lib/types";
import { useNowEvery } from "@/app/lib/use-now";
import { useAuth } from "@/app/providers/auth-provider";
import { useMotion } from "@/app/providers/motion-provider";
import { useMarketStore } from "@/app/stores/market-store";
import { useMomentStore } from "@/app/stores/moment-store";
import { useProfileStore } from "@/app/stores/profile-store";
import { useTradeStore } from "@/app/stores/trade-store";
import { announceKeepClear } from "@/app/lib/floating";
import styles from "@/app/components/trade/trade-drawer.module.scss";
import { Term } from "@/app/components/common/tip";

const PRESETS = [1, 10, 25, 50, 100];
export { FEE_RATE };

/** Who pays the trading fee: every trade, or (the market package) only sales of shares bought in the last `hours`. */
export type FeeRule = { rate: number; quickSellsOnly: boolean; hours: number };

/**
 * The fee rule in force: from the portfolio when there is one (the API says it there), else from the
 * market-wide market-package flag, which is the same answer for everyone.
 */
export function useFeeRule(): FeeRule {
  const economy = useProfileStore((state) => state.portfolio?.economy ?? null);
  const flag = useFeature("market-package");
  const quickSellsOnly = economy?.fee_on ? economy.fee_on === "quick_sells" : flag;
  return { rate: economy?.fee_rate ?? FEE_RATE, quickSellsOnly, hours: economy?.quick_sell_hours ?? 24 };
}

/** "1%" for a fee rate of 0.01. */
export function feePct(rate: number) {
  return `${Number((rate * 100).toFixed(2))}%`;
}

/**
 * How many of `quantity` shares of a holding a sale would pay the fee on, under `rule`: all of them,
 * or the ones bought in the last day that queued sells haven't used up (all of them when the API
 * didn't say how many are recent).
 */
export function feeSharesFor(rule: FeeRule, quantity: number, holding: { fee_shares?: number | null } | null | undefined, queued = 0) {
  if (!rule.quickSellsOnly) return quantity;
  const recent = holding?.fee_shares;
  return recent === null || recent === undefined ? quantity : saleFeeShares({ quantity, recent, queued });
}

// Buying Towa takes some convincing: the submit button says each of these in turn before it sends anything.
const TOWA_DOUBTS = ["ARE YOU SURE?", "I'D RECONSIDER", "EXPERTS ADVISE AGAINST THIS"];
const TOWA_REGRETS = ["Regrettably,", "Unfortunately,", "Against all recommendations,", "Against expert advice,", "Sadly,"];

/**
 * What you can spend on a buy: Cash with every hold already taken out, what's held and for what
 * (queued buys, IPO subscriptions), and what's left once this order holds its share. A queued buy
 * holds its estimate plus a margin for the price moving before the batch (the API's
 * order_hold_margin); whatever the fill doesn't use comes back.
 */
function CashToSpend({ cash, held, margin, total, qty, tooMuch }: { cash: number; held: number; margin: number; total: number; qty: number; tooMuch: boolean }) {
  const pending = useProfileStore((state) => state.pendingLiveOrders);
  const buys = pending.filter((order) => order.side === "buy" && order.held_cash > 0);
  // The orders list can lag the balance by a moment; never claim more for orders than is held.
  const forOrders = Math.min(held, buys.reduce((sum, order) => sum + order.held_cash, 0));
  const forIpo = held - forOrders;
  const hold = Math.min(Math.max(cash, 0), total * (1 + margin));
  const after = cash - hold;
  return (
    <dl className={styles.cash}>
      <dt>Cash to spend</dt>
      <dd className={cash < 0 ? styles.warn : undefined}>{money(cash)}</dd>
      {forOrders >= 0.005 ? (
        <>
          <dt className={styles.held}>
            held for {buys.length} queued buy{buys.length === 1 ? "" : "s"}
          </dt>
          <dd className={styles.held}>{money(forOrders)}</dd>
        </>
      ) : null}
      {forIpo >= 0.005 ? (
        <>
          <dt className={styles.held}>held for IPO subscriptions</dt>
          <dd className={styles.held}>{money(forIpo)}</dd>
        </>
      ) : null}
      {cash < 0 ? (
        <dd className={`${styles.after} ${styles.red}`}>In the red: sell something first</dd>
      ) : qty > 0 ? (
        <>
          <dt className={styles.after} title={`A queued buy holds ${Math.round(margin * 100)}% over its estimate in case the price moves before the batch; what the fill doesn't use comes back.`}>
            Left after this order
          </dt>
          <dd className={`${styles.after} ${tooMuch ? styles.warn : ""}`}>{tooMuch ? "not enough cash" : `≈ ${money(after)}`}</dd>
        </>
      ) : null}
    </dl>
  );
}

/**
 * The buyback on the ticket (buyback-spotlight): today's offer, the step-down, what's left at it.
 * `held` / `yours`: the seller's shares, and how many of them the offer pays on.
 */
function BuybackNote({ asset, held, yours }: { asset: MarketAsset; held: number; yours: number }) {
  const now = useNowEvery(60_000);
  const plan = planOf(asset, now);
  if (!plan) return null;
  const noneOfYours = held > 0 && yours <= 0;
  return (
    <div className={styles.supplyNote} data-tone="buyback">
      <div className={styles.bbHead}>
        <BuybackPill asset={asset} now={now} size="md" />
        <span>
          Broker pays <b>{n2(plan.backUnder || noneOfYours ? plan.frozen : plan.offer)}</b> a share
        </span>
      </div>
      {plan.backUnder ? null : <BuybackMeter steps={plan.steps} endLabel={null} size="sm" />}
      <p>
        {plan.backUnder ? (
          <>The extra shares are all sold back: sells get the frozen {n2(plan.frozen)}, and trading reopens at the Open.</>
        ) : (
          <>
            <b>{Math.ceil(plan.over).toLocaleString("en-US")}</b> shares left at {pctLabel(plan.pct)}; past those, sells get the frozen {n2(plan.frozen)}.
            {noneOfYours ? " Yours were bought after the last tick before the buyback, so they get the frozen price." : yours < held ? ` ${Math.ceil(yours).toLocaleString("en-US")} of yours get the offer.` : ""}
            {plan.nextStepAt !== null && plan.nextPct !== null ? ` ${pctLabel(plan.nextPct)} in ${untilText(plan.nextStepAt - now)}.` : ""} No buys until it ends.
          </>
        )}
      </p>
    </div>
  );
}

/**
 * What the order runs into on the supply side: sold out, the last shares, buys queued ahead of it,
 * shares back at the next tick, or a buyback.
 */
function SupplyNote({ asset, live, side, qty, held, yours }: { asset: MarketAsset; live: SupplyNow; side: TradeSide; qty: number; held: number; yours: number }) {
  const spotlight = useBuybackSpotlight();
  const tf = useTimeFormat();
  const queued = useQueuedBuys(side === "buy" && asset.trading_state !== "buyback" ? asset.symbol : null);
  const forSale = live.forSale;
  const max = asset.max_supply ?? null;
  if (spotlight && asset.trading_state === "buyback" && asset.buyback) return <BuybackNote asset={asset} held={held} yours={yours} />;
  if (asset.trading_state === "buyback" && asset.buyback) {
    const bb = asset.buyback;
    const next = bb.next_step_at ? new Date(bb.next_step_at) : null;
    return (
      <p className={styles.supplyNote} data-tone="buyback">
        <b>
          <Term k="buyback">Buyback</Term>
        </b>{" "}
        The broker pays <b>{n2(bb.price)}</b> a share ({Math.round(bb.multiplier * 100)}% of the frozen {n2(bb.frozen_price)}) for the{" "}
        {Math.ceil(bb.shares_over).toLocaleString("en-US")} shares still over the max
        {next ? `, ${Math.round(Math.max(bb.floor, bb.multiplier - bb.daily_step) * 100)}% from ${tf.format(next, { weekday: "short" })} ${tf.clock(next, { alongside: true })}` : ""}. Past that, sells get the frozen price. No buys until it ends.
      </p>
    );
  }
  if (side !== "buy" || forSale === null) return null;
  // Shares players sold since the last tick (the supply hold): on sale again at the next one.
  const back = live.heldBack >= 1 && live.backAt !== null ? { shares: Math.floor(live.heldBack), at: new Date(live.backAt) } : null;
  const backLine = back ? `${back.shares.toLocaleString("en-US")} sold ${back.shares === 1 ? "share comes" : "shares come"} back at ${tf.clock(back.at)}` : "";
  if (live.soldOut) {
    return back ? (
      <p className={styles.supplyNote} data-tone="soldout">
        <b>
          <Term k="sold-out">Sold out</Term>
        </b>{" "}
        until the next <Term k="held-back">tick</Term>: {backLine}.
      </p>
    ) : (
      <p className={styles.supplyNote} data-tone="soldout">
        <b>
          <Term k="sold-out">Sold out</Term>
        </b>{" "}
        Every share for sale is taken. Buys open again when shares come back on sale.
      </p>
    );
  }
  const low = max !== null && max > 0 ? forSale / max < 0.1 : false;
  // Batches fill oldest order first, so buys already queued take what's for sale before this one.
  const ahead = queued ? Math.floor(queued.shares) : 0;
  const open = Math.max(0, Math.floor(forSale) - ahead);
  if (!low && qty <= open) return null;
  return (
    <p className={styles.supplyNote} data-tone="low">
      <b>{Math.floor(forSale).toLocaleString("en-US")}</b> <Term k="max-supply">shares left for sale</Term>
      {ahead >= 1 ? (
        <>
          , <b>{ahead.toLocaleString("en-US")}</b> already <Term k="queued-buys">queued to buy</Term> ahead of you
        </>
      ) : null}
      {qty <= open
        ? "."
        : ahead < 1
          ? ". Your batch fills what's left when it runs."
          : open >= 1
            ? `. Orders fill first come, first served, so yours would get about ${open.toLocaleString("en-US")}.`
            : ". Orders fill first come, first served, so yours may get none."}
      {back ? (
        <>
          {" "}
          <Term k="held-back">{backLine}</Term>, for orders placed after that.
        </>
      ) : null}
    </p>
  );
}

/**
 * A − or + beside the share box: a tap (or Enter/Space) steps once; held down it keeps stepping,
 * faster as it goes, until let go.
 */
function ShareStep({ label, disabled, onStep, children }: { label: string; disabled: boolean; onStep: () => void; children: ReactNode }) {
  const hold = useRef({ timer: 0, repeated: false });
  // The newest onStep, so a hold that outlives a render still steps against the current max.
  const latest = useRef(onStep);
  useEffect(() => {
    latest.current = onStep;
  });
  useEffect(() => {
    const held = hold.current;
    return () => window.clearTimeout(held.timer);
  }, []);
  // Reaching the max (or one share) turns the button off mid-hold; the hold ends there.
  useEffect(() => {
    if (!disabled) return;
    window.clearTimeout(hold.current.timer);
    hold.current.repeated = false;
  }, [disabled]);
  const stop = () => {
    window.clearTimeout(hold.current.timer);
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
  };
  const start = (event: ReactPointerEvent) => {
    if (event.button !== 0) return;
    stop();
    hold.current.repeated = false;
    const next = (wait: number) => {
      hold.current.timer = window.setTimeout(() => {
        hold.current.repeated = true;
        latest.current();
        next(wait > 100 ? 90 : Math.max(35, wait * 0.9));
      }, wait);
    };
    next(400);
    // A button that turns disabled at the max stops getting pointer events, so listen on the window.
    window.addEventListener("pointerup", stop, { once: true });
    window.addEventListener("pointercancel", stop, { once: true });
  };
  const click = () => {
    if (hold.current.repeated) hold.current.repeated = false;
    else onStep();
  };
  return (
    <button type="button" className={styles.step} aria-label={label} disabled={disabled} onPointerDown={start} onPointerLeave={stop} onContextMenu={(event) => event.preventDefault()} onClick={click}>
      {children}
    </button>
  );
}

export function n2(value: number | null | undefined) {
  return value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toFixed(2);
}

/**
 * The order form: side, shares, estimate, submit, and the queued state. Used by
 * the global drawer and inline on the stock dossier.
 */
export function TradeTicket({
  asset,
  initialSide = "buy",
  autoFocus = false,
  onClose,
  onFilled,
  onPlaced,
  artSize = "large",
}: {
  asset: MarketAsset;
  /** Size of her reaction in the queued state: full width in the stock page sidebar, smaller in the drawer. */
  artSize?: "large" | "small";
  initialSide?: TradeSide;
  autoFocus?: boolean;
  /** Called when a link inside the ticket navigates away, or on Done. */
  onClose?: () => void;
  /** Called after an order fills immediately (the fill moment takes over). */
  onFilled?: () => void;
  /** Called once an order is accepted (queued or filled), e.g. to toss the stock page's coin. */
  onPlaced?: () => void;
}) {
  const trackOrder = useTradeStore((state) => state.trackOrder);
  const { calm } = useMotion();
  const marketStatus = useMarketStore((state) => state.marketStatus);
  const portfolio = useProfileStore((state) => state.portfolio);
  const refreshTradingState = useProfileStore((state) => state.refreshTradingState);
  const allowance = useProfileStore((state) => state.orderAllowance);
  const pushFill = useMomentStore((state) => state.pushFill);
  const { user } = useAuth();
  const tf = useTimeFormat();
  // A stock frozen for a buyback can only be sold (to the broker), so the ticket opens on Sell.
  const startSide: TradeSide = asset.trading_state === "buyback" ? "sell" : initialSide;
  const [side, setSide] = useState<TradeSide>(startSide);
  // A buyback starting or ending while the ticket is open moves it to the new starting side.
  const [seenStartSide, setSeenStartSide] = useState(startSide);
  if (seenStartSide !== startSide) {
    setSeenStartSide(startSide);
    setSide(startSide);
  }
  const [quantity, setQuantity] = useState("25");
  const [doubts, setDoubts] = useState({ order: "", count: 0 });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<TradeFailureNotice | null>(null);
  const [queued, setQueued] = useState<TradeConfirmation | null>(null);
  const qtyInput = useRef<HTMLInputElement | null>(null);
  const qtyRow = useRef<HTMLDivElement | null>(null);
  const qtyId = useId();
  const failureRef = useRef<HTMLDivElement | null>(null);
  const symbol = asset.symbol.toUpperCase();

  // Whatever floats over the page (the chat window) moves off the ticket as soon as it's there.
  useEffect(() => announceKeepClear(), []);
  // Typing straight away suits a mouse and keyboard. On a touch screen focusing the box raises the
  // keyboard over the ticket, so there it waits to be tapped.
  useEffect(() => {
    if (!autoFocus || window.matchMedia?.("(pointer: coarse)").matches) return;
    const id = window.setTimeout(() => qtyInput.current?.focus(), 60);
    return () => window.clearTimeout(id);
  }, [autoFocus]);
  // When a phone's keyboard does come up over the ticket on a page, bring the share box up so the
  // estimate stays in view under it. (The drawer lifts itself above the keyboard and does the same.)
  const revealTimer = useRef(0);
  const revealQty = () => {
    if (!window.matchMedia?.("(pointer: coarse)").matches || qtyRow.current?.closest("[role='dialog']")) return;
    window.clearTimeout(revealTimer.current);
    revealTimer.current = window.setTimeout(() => {
      const row = qtyRow.current;
      if (!row) return;
      // Already in the top half of what's showing: leave the page where it is.
      const top = row.getBoundingClientRect().top - (window.visualViewport?.offsetTop ?? 0);
      if (top >= 0 && top < (window.visualViewport?.height ?? window.innerHeight) / 2) return;
      row.scrollIntoView({ block: "start" });
    }, 350);
  };
  useEffect(() => () => window.clearTimeout(revealTimer.current), []);
  // On a phone the submit button stays pinned, so what went wrong can be out of view above it.
  useEffect(() => {
    if (failure) failureRef.current?.scrollIntoView({ block: "center" });
  }, [failure]);

  const holding = useMemo(() => portfolio?.holdings.find((item) => item.symbol.toUpperCase() === symbol) ?? null, [portfolio, symbol]);
  const close = () => onClose?.();

  const qty = Math.max(0, Math.floor(Number(quantity) || 0));
  // Supply: a stock in a buyback takes no buys and the broker pays its buyback price for sells; a
  // sold-out stock takes no buys until shares come back on sale. Shares sold since the last tick come
  // back at the next one (the supply hold): an order placed from that tick's batch on can take them.
  const frozen = asset.trading_state === "buyback";
  const batchNow = useNowEvery(ORDER_BATCH_MS);
  const live = supplyNow(asset, batchNow);
  const forSale = live.forSale;
  const soldOut = !frozen && live.soldOut;
  const buyBlocked = side === "buy" && (frozen || soldOut);
  const toBroker = frozen && side === "sell" && Boolean(asset.buyback);
  const pending = useProfileStore((state) => state.pendingLiveOrders);
  const queuedSells = pending.filter((order) => order.side === "sell" && order.symbol.toUpperCase() === symbol).reduce((sum, order) => sum + order.requested_quantity, 0);
  // Selling to the broker: the offer on the shares still over the max that you held before the last
  // tick ahead of the buyback (less sells you've queued, which fill first), the frozen price on the rest.
  const brokerPlan = toBroker ? planOf(asset, batchNow) : null;
  const yours = yourOfferShares({ held: holding?.quantity ?? 0, eligible: holding?.buyback_offer_shares ?? null, queued: queuedSells });
  const brokerQuote = brokerPlan ? (yours > 0 && brokerPlan.over > 0 ? brokerPlan.offer : brokerPlan.frozen) : asset.buyback?.price;
  const quote = toBroker ? brokerQuote : side === "buy" ? asset.current_ask_price ?? asset.current_mid_price : asset.current_bid_price ?? asset.current_mid_price;
  // What a share should fill at: the quote moved by slippage on the order's size (a sale to the
  // broker has no slippage). The batch still prices it then, after the orders ahead of it.
  const depth = asset.liquidity_depth ?? null;
  const slip = toBroker ? 0 : slippageFraction(qty, depth);
  const price = quote === null || quote === undefined ? null : toBroker ? (brokerPlan ? buybackSell(brokerPlan, qty, yours).price : quote) : fillPrice(side, quote, qty, depth);
  // The fee: on every share of every trade, or (the market package) none on buys and, on a sale, only
  // the shares bought in the last day that queued sells (which fill first, newest shares first)
  // haven't already taken. It comes out of Credit first; Cash pays the shares and whatever Credit
  // doesn't cover. A sale also earns a little Credit.
  const feeRule = useFeeRule();
  const feeNow = useNowEvery(60_000);
  const buyFeeRate = feeRule.quickSellsOnly ? 0 : feeRule.rate;
  // Buys already queued on this stock fill first too, and their shares are recent when this sale lands.
  const queuedBuys = pending.filter((order) => order.side === "buy" && order.symbol.toUpperCase() === symbol).reduce((sum, order) => sum + order.requested_quantity, 0);
  const recentHolding = holding && holding.fee_shares !== null && holding.fee_shares !== undefined ? { fee_shares: holding.fee_shares + queuedBuys } : holding;
  const feeShares = side === "buy" ? (feeRule.quickSellsOnly ? 0 : qty) : feeSharesFor(feeRule, qty, recentHolding, queuedSells);
  const { fee, feeFromCredit, total, creditEarned } = orderTotals({
    side,
    price: price ?? 0,
    quantity: qty,
    credit: portfolio?.credit_balance ?? 0,
    sellCreditRate: portfolio?.economy?.sell_credit_rate ?? 0,
    feeRate: side === "buy" ? buyFeeRate : feeRule.rate,
    feeShares,
  });
  // The holding's recent shares that queued sells leave for this one (null when the API didn't say).
  const recentLeft = holding?.fee_shares === null || holding?.fee_shares === undefined ? null : Math.max(0, holding.fee_shares + queuedBuys - queuedSells);
  const sellPaysFee = qty > 0 ? feeShares > 0 : recentLeft !== 0;
  const feeLabel = !feeRule.quickSellsOnly ? "Fee (~1%)" : side === "buy" ? "No fee on buys" : sellPaysFee ? `Fee (~${feePct(feeRule.rate)})` : "No fee";
  const feeFreeAt = holding?.fee_free_at ? new Date(holding.fee_free_at) : null;
  const feeFreeIn = feeFreeAt && Number.isFinite(feeFreeAt.getTime()) && feeFreeAt.getTime() > feeNow ? feeFreeAt : null;
  const tradingOpen = marketStatus?.is_trading_open ?? true;
  const clock = getMarketClock(batchNow);
  const batchAt = asset.next_live_order_execute_after ? new Date(asset.next_live_order_execute_after) : clock.nextBatchAt;
  const queuedAhead = asset.pending_live_order_count ?? 0;
  const canSell = (holding?.quantity ?? 0) > 0;
  const tooMuch = side === "buy" ? (portfolio ? total > portfolio.cash_balance : false) : qty > (holding?.quantity ?? 0);

  const room = allowance ? Math.max(0, Math.floor(allowance.remaining)) : Infinity;
  // MAX: the biggest order that goes through. A buy stops at the shares left this tick, the shares
  // for sale and what Cash covers at the slipped ask with the fee; a sale at what you hold that
  // queued sells haven't promised, within the shares left this tick (ALL when that's everything).
  const maxSell = maxSellShares({ held: holding?.quantity ?? 0, queued: queuedSells, room: Number.isFinite(room) ? room : null });
  const maxBuy =
    portfolio && !frozen && !soldOut
      ? maxBuyShares({
          ask: asset.current_ask_price ?? asset.current_mid_price,
          depth,
          cash: portfolio.cash_balance,
          credit: portfolio.credit_balance,
          room: Number.isFinite(room) ? room : null,
          forSale,
          feeRate: buyFeeRate,
        })
      : null;
  const maxShares = side === "buy" ? maxBuy : canSell ? maxSell.shares : null;
  const maxLabel = side === "sell" && maxSell.all ? "ALL" : "MAX";
  const setMax = () => {
    if (maxShares !== null) setQuantity(String(maxShares));
  };
  // A share button sets the count to its number; one over what the order can take is off (MAX is
  // the most). The −/+ buttons move one share within the same max.
  const presetOver = (value: number) => maxShares !== null && value > maxShares;
  const step = (delta: number) => setQuantity((current) => String(stepShares(Number(current) || 0, delta, maxShares)));

  // Changing the shares, side or stock makes it a new order, so the doubts start over.
  const towaBuy = side === "buy" && symbol === "TOW";
  const orderKey = `${symbol}:${side}:${qty}`;
  if (doubts.count > 0 && doubts.order !== orderKey) setDoubts({ order: "", count: 0 });
  const doubtCount = towaBuy && doubts.order === orderKey ? doubts.count : 0;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!user) {
      setFailure({ title: "Sign in to trade", message: "Make an account and you start with $10,000 of play money." });
      return;
    }
    if (userNeedsEmailVerification(user)) {
      setFailure({ title: "Verify your email first", message: "Open the link we emailed you, then come back to trade." });
      return;
    }
    if (!tradingOpen) {
      setFailure({ title: "Market is closed", message: marketStatus?.trading_message || "Trading is paused while the market settles. Try again in a minute." });
      return;
    }
    if (!qty) return;
    if (towaBuy && doubtCount < TOWA_DOUBTS.length) {
      setDoubts({ order: orderKey, count: doubtCount + 1 });
      return;
    }
    setDoubts({ order: "", count: 0 });
    setBusy(true);
    setFailure(null);
    try {
      const previous = holding ? { quantity: holding.quantity, avg_cost_basis: holding.avg_cost_basis } : null;
      const result = await apiFetch<TradeExecutionResult>(`/api/market/orders/${side}`, { method: "POST", body: JSON.stringify({ symbol: asset.symbol, quantity: qty }) });
      onPlaced?.();
      const confirmation = buildTradeConfirmation({ result: { ...result, side: result.side || side, symbol: result.symbol || asset.symbol }, currentMidPrice: asset.current_mid_price, previousHolding: previous });
      if (confirmation.mode === "queued") {
        setQueued(confirmation);
        if (confirmation.orderId !== null) trackOrder(confirmation.orderId);
      } else if (confirmation.filledQuantity > 0) {
        // Instant fills (no batch): only when the response really carries a fill.
        pushFill({
          id: String(confirmation.orderId ?? Date.now()),
          side: confirmation.side,
          symbol: confirmation.symbol,
          name: asset.display_name,
          quantity: confirmation.filledQuantity,
          price: confirmation.executedPrice,
          fee: confirmation.fee,
          gross: confirmation.grossValue,
          realized: confirmation.realizedPnl,
          avgCost: confirmation.side === "buy" ? confirmation.nextAvgCost : confirmation.previousAvgCost,
          at: confirmation.filledAt ?? new Date().toISOString(),
        });
        onFilled?.();
      }
      await refreshTradingState();
    } catch (error) {
      const code = String((error as Error).message || error);
      setFailure(getTradeFailureNotice(code, side, asset.symbol, (error as { body?: Record<string, unknown> | null }).body));
      // Over the share limit: the meter may be behind (an order placed in another tab), so catch it up.
      if (code.includes("live_order_limit_exceeded")) void useProfileStore.getState().fetchPortfolioOrders();
    } finally {
      setBusy(false);
    }
  }

  return (
    queued ? (
          <div key={queued.orderId ?? queued.requestedQuantity} className={`${styles.queued} ${calm ? "" : styles.qPlay}`} data-side={queued.side} data-art={artSize}>
            <div className={styles.qStage}>
              <ArtSlot kind="reaction" pose={queued.side === "buy" ? "moon" : "smug"} symbol={symbol} icon={asset.icon} width={artSize === "large" ? 520 : 260} vignette fadeLength={0.3} className={styles.qArt} />
              <div className={styles.qBand}>
                <span>QUEUED</span>
                <small>{queued.executeAfter ? `${tf.clock(queued.executeAfter)} batch` : "next batch"}</small>
              </div>
            </div>
            <p>
              {queued.side === "buy" && queued.symbol.toUpperCase() === "TOW" ? `${TOWA_REGRETS[Number(queued.orderId ?? queued.requestedQuantity) % TOWA_REGRETS.length]} ` : null}
              <b className={queued.side === "buy" ? styles.up : styles.down}>
                {queued.side.toUpperCase()} {queued.requestedQuantity.toLocaleString("en-US")} {queued.symbol}
              </b>{" "}
              is in the {queued.executeAfter ? tf.clock(queued.executeAfter) : "next"} batch.
              {queued.remainingIntervalShares !== null ? ` You can queue ${queued.remainingIntervalShares.toLocaleString("en-US")} more shares before the next tick.` : ""}
            </p>
            <p className={styles.dim}>We&apos;ll show you the fill when it lands. You can cancel from the Activity tab until then.</p>
            <div className={styles.qActions}>
              <Link href="/market/activity" className={styles.ghost} onClick={close}>
                Pending orders
              </Link>
              <button type="button" className={styles.ghost} onClick={() => setQueued(null)}>
                Another order
              </button>
              <button type="button" className={styles.primary} onClick={() => (onClose ? onClose() : setQueued(null))}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <form className={styles.form} onSubmit={(event) => void submit(event)}>
            <div className={styles.seg} role="group" aria-label="Side">
              <button type="button" data-side="buy" aria-pressed={side === "buy"} onClick={() => setSide("buy")}>
                BUY
              </button>
              <button type="button" data-side="sell" aria-pressed={side === "sell"} onClick={() => setSide("sell")} disabled={!canSell && Boolean(user)} title={!canSell ? "You don't hold any" : undefined}>
                SELL
              </button>
            </div>
            <div ref={qtyRow} className={styles.qty} data-reveal>
              <label htmlFor={qtyId}>SHARES</label>
              <ShareStep label="One share fewer" disabled={qty <= 1} onStep={() => step(-1)}>
                <FaMinus aria-hidden="true" />
              </ShareStep>
              <input id={qtyId} ref={qtyInput} inputMode="numeric" value={quantity} onChange={(event) => setQuantity(event.target.value.replace(/[^\d]/g, "").slice(0, 6))} onFocus={revealQty} aria-label="Shares" />
              <ShareStep label="One share more" disabled={qty >= (maxShares ?? 999_999)} onStep={() => step(1)}>
                <FaPlus aria-hidden="true" />
              </ShareStep>
            </div>
            <div className={styles.presets}>
              {PRESETS.map((value) => (
                <button key={value} type="button" aria-pressed={qty === value} disabled={presetOver(value)} onClick={() => setQuantity(String(value))}>
                  {value}
                </button>
              ))}
              {maxShares !== null ? (
                <button
                  type="button"
                  className={styles.max}
                  aria-pressed={qty === maxShares && maxShares > 0}
                  onClick={setMax}
                  disabled={maxShares < 1}
                  title={
                    side === "buy"
                      ? `The most this order can buy: ${maxShares.toLocaleString("en-US")} sh`
                      : `The most this order can sell: ${maxShares.toLocaleString("en-US")} sh`
                  }
                >
                  <b>{maxLabel}</b>
                  <small>{maxShares.toLocaleString("en-US")}</small>
                </button>
              ) : null}
            </div>
            <OrderAllowanceMeter order={qty} />
            <dl className={styles.est}>
              <dt>
                <Term k="spread">{toBroker ? "Buyback price" : side === "buy" ? "Ask" : "Bid"}</Term>
              </dt>
              <dd>{n2(quote)}</dd>
              {qty > 0 && n2(price) !== n2(quote) ? (
                <>
                  <dt>
                    <Term k="slippage">Est. fill</Term>
                  </dt>
                  <dd>{n2(price)}/sh</dd>
                </>
              ) : null}
              <dt>Shares</dt>
              <dd>{qty.toLocaleString("en-US")}</dd>
              <dt>
                <Term k="fee">{feeLabel}</Term>
              </dt>
              <dd>
                {money(fee)}
                {feeFromCredit > 0 ? <small>{feeFromCredit >= fee - 0.005 ? " from Credit" : ` (${money(feeFromCredit)} from Credit)`}</small> : null}
              </dd>
              {creditEarned > 0.005 ? (
                <>
                  <dt>
                    <Term k="credit">Credit earned</Term>
                  </dt>
                  <dd>+{money(creditEarned)}</dd>
                </>
              ) : null}
              <dt className={styles.total}>{side === "buy" ? "You pay" : "You get"}</dt>
              <dd className={styles.total}>{money(total)}</dd>
            </dl>
            {feeRule.quickSellsOnly && side === "sell" && recentLeft !== null && feeShares > 0 ? (
              <p className={styles.note} suppressHydrationWarning>
                {feePct(feeRule.rate)} fee on the {feeShares.toLocaleString("en-US")} share{feeShares === 1 ? "" : "s"} bought in the last {feeRule.hours}h
                {feeFreeIn ? `; fee-free from ${tf.clock(feeFreeIn)} (in ${untilText(feeFreeIn.getTime() - feeNow)})` : ""}
              </p>
            ) : null}
            {slip >= BIG_ORDER_SLIP && qty > 0 ? (
              <p className={styles.note}>
                Big order: about {(slip * 100).toFixed(1)}% <Term k="slippage">price impact</Term>
              </p>
            ) : null}
            {portfolio && side === "buy" ? (
              <CashToSpend cash={portfolio.cash_balance} held={portfolio.held_cash} margin={portfolio.order_hold_margin} total={total} qty={qty} tooMuch={tooMuch} />
            ) : portfolio ? (
              <p className={`${styles.note} ${tooMuch ? styles.warn : ""}`}>
                You hold {(holding?.quantity ?? 0).toLocaleString("en-US")} sh{tooMuch ? " · you don't hold that many" : ""}
              </p>
            ) : null}
            <SupplyNote asset={asset} live={live} side={side} qty={qty} held={holding?.quantity ?? 0} yours={yourOfferShares({ held: holding?.quantity ?? 0, eligible: holding?.buyback_offer_shares ?? null })} />
            <p className={styles.batch} suppressHydrationWarning>
              Fills in the <b>{tf.clock(batchAt)}</b> <Term k="batch">batch</Term>
              {queuedAhead ? ` · ${queuedAhead} order${queuedAhead === 1 ? "" : "s"} queued on ${asset.symbol}` : ""}. The final price is set when the batch executes.
            </p>
            {failure ? (
              <div ref={failureRef} className={styles.fail} role="alert">
                <b>{failure.title}</b>
                <span>{failure.message}</span>
                {!user ? (
                  <span className={styles.failLinks}>
                    <Link href="/register" onClick={close}>
                      Make an account
                    </Link>{" "}
                    ·{" "}
                    <Link href="/login" onClick={close}>
                      Sign in
                    </Link>
                  </span>
                ) : userNeedsEmailVerification(user) ? (
                  <span className={styles.failLinks}>
                    <Link href="/verify-email" onClick={close}>
                      Didn’t get it? Send a new link
                    </Link>
                  </span>
                ) : null}
              </div>
            ) : null}
            {!user ? (
              <>
                <Link href="/register" onClick={close} className={styles.submit}>
                  MAKE AN ACCOUNT TO TRADE
                </Link>
                <p className={styles.batch}>
                  Play money, free to join. Already have an account?{" "}
                  <span className={styles.failLinks}>
                    <Link href="/login" onClick={close}>
                      Sign in
                    </Link>
                  </span>
                  .
                </p>
              </>
            ) : (
            <button type="submit" className={`${styles.submit} ${side === "sell" ? styles.sell : ""}`} disabled={busy || !qty || !tradingOpen || buyBlocked}>
              {busy
                ? "SENDING…"
                : !tradingOpen
                  ? "MARKET CLOSED"
                  : buyBlocked
                    ? frozen
                      ? "FROZEN FOR A BUYBACK"
                      : "SOLD OUT"
                    : doubtCount > 0
                      ? TOWA_DOUBTS[doubtCount - 1]
                      : frozen
                      ? `SELL ${qty.toLocaleString("en-US")} TO THE BROKER`
                      : `${side.toUpperCase()} ${qty.toLocaleString("en-US")} ${asset.symbol}${side === "buy" && forSale !== null && qty > forSale ? ` (${Math.floor(forSale).toLocaleString("en-US")} LEFT)` : ""}`}
            </button>
            )}
          </form>
        )
  );
}
