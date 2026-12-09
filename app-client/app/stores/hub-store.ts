"use client";

import { useEffect } from "react";
import { create } from "zustand";
import { apiFetch } from "@/app/lib/api";
import {
  normalizeMarketAdjustmentSummary,
  normalizeMarketHubResponse,
  normalizeMarketHubTrade,
  normalizeMarketLiveOrderFlow,
  normalizeMarketLiveOrderSummary,
} from "@/app/lib/normalizers";
import type {
  MarketAdjustmentSummary,
  MarketHubResponse,
  MarketHubTrade,
  MarketLiveOrderFlow,
  MarketLiveOrderSummary,
} from "@/app/lib/types";
import { onMarketEvent } from "@/app/stores/market-store";

// Live market hub state for the Market tabs and the floor: recent fills, the live-order
// queue, activity windows and tick outcomes. HTTP loads it, websocket events keep it fresh,
// and a slow poll reconciles anything the socket missed.

const TRADE_PAGE = 100;
const MAX_LIVE_TRADES = 1_500;
const TRIM_TO = 1_000;

/** The API's tape cursor (base64url of { ts, id }) pointing just past this trade. */
function tradeCursor(trade: MarketHubTrade | undefined) {
  if (!trade) return null;
  const json = JSON.stringify({ ts: trade.ts, id: trade.id });
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
const RECONCILE_MS = 60_000;
const BATCH_MS = 10 * 60 * 1000;

/** The 10-minute batch a fill belongs to, as the tape groups them. */
export function batchKeyOf(ts: string) {
  return Math.floor(new Date(ts).getTime() / BATCH_MS);
}

/** Older than `other` in the tape's order: fills in one write share a time, so ids break the tie. */
function isOlderTrade(trade: MarketHubTrade, other: MarketHubTrade) {
  return trade.ts < other.ts || (trade.ts === other.ts && trade.id < other.id);
}

/** A batch as the server counted it: a landing can carry fewer rows than it filled. */
export type BatchTotals = { fills: number; gross: number; buy: number };

type OrderFlash = { symbol: string; side: "buy" | "sell"; at: number };

type HubState = {
  hub: MarketHubResponse | null;
  trades: MarketHubTrade[];
  nextCursor: string | null;
  liveOrders: MarketLiveOrderSummary | null;
  adjustments: MarketAdjustmentSummary | null;
  lastFlash: OrderFlash | null;
  /** When the last batch of fills landed; the heatmap only changes its order then. */
  landedAt: number;
  batchTotals: Record<number, BatchTotals>;
  error: string | null;
  isLoading: boolean;
  isLoadingMore: boolean;
  loadHub: () => Promise<void>;
  loadMoreTrades: () => Promise<void>;
  loadLiveOrders: () => Promise<void>;
  loadAdjustments: () => Promise<void>;
};

export const useHubStore = create<HubState>((set, get) => ({
  hub: null,
  trades: [],
  nextCursor: null,
  liveOrders: null,
  adjustments: null,
  lastFlash: null,
  landedAt: 0,
  batchTotals: {},
  error: null,
  isLoading: true,
  isLoadingMore: false,

  loadHub: async () => {
    try {
      const result = await apiFetch<Record<string, unknown>>(`/api/market/hub?trade_limit=${TRADE_PAGE}`, { cache: "no-store" });
      const hub = normalizeMarketHubResponse(result);
      set((state) => {
        // Keep any older pages we already loaded behind the fresh first page.
        const fresh = hub.recent_trades.items;
        const freshIds = new Set(fresh.map((trade) => trade.id));
        const oldest = fresh.at(-1);
        const older = oldest ? state.trades.filter((trade) => !freshIds.has(trade.id) && isOlderTrade(trade, oldest)) : [];
        return {
          hub,
          trades: [...fresh, ...older],
          nextCursor: older.length ? state.nextCursor : hub.recent_trades.next_cursor,
          liveOrders: hub.activity.live_orders,
          error: null,
          isLoading: false,
        };
      });
    } catch (error) {
      set({ error: String((error as Error).message || error), isLoading: false });
    }
  },

  loadMoreTrades: async () => {
    const cursor = get().nextCursor;
    if (!cursor || get().isLoadingMore) return;
    set({ isLoadingMore: true });
    try {
      const result = await apiFetch<{ items?: Array<Record<string, unknown>>; next_cursor?: string | null }>(
        `/api/market/trades?limit=${TRADE_PAGE}&cursor=${encodeURIComponent(cursor)}`,
        { cache: "no-store" },
      );
      const items = (result.items ?? []).map(normalizeMarketHubTrade);
      set((state) => {
        const ids = new Set(state.trades.map((trade) => trade.id));
        return {
          trades: [...state.trades, ...items.filter((trade) => !ids.has(trade.id))],
          nextCursor: result.next_cursor ? String(result.next_cursor) : null,
        };
      });
    } catch {
      // Leave the cursor so the player can retry.
    } finally {
      set({ isLoadingMore: false });
    }
  },

  loadLiveOrders: async () => {
    try {
      const result = await apiFetch<Record<string, unknown>>("/api/market/live-orders/summary?limit=200", { cache: "no-store" });
      set({ liveOrders: normalizeMarketLiveOrderSummary(result) });
    } catch {}
  },

  loadAdjustments: async () => {
    try {
      const result = await apiFetch<Record<string, unknown>>("/api/market/adjustments/summary?recent_limit=500", { cache: "no-store" });
      set({ adjustments: normalizeMarketAdjustmentSummary(result) });
    } catch {}
  },
}));

export async function fetchLiveOrderFlow(symbol: string | null): Promise<MarketLiveOrderFlow | null> {
  try {
    const query = symbol ? `?symbol=${encodeURIComponent(symbol)}` : "";
    const result = await apiFetch<Record<string, unknown>>(`/api/market/live-orders/flow${query}`, { cache: "no-store" });
    return normalizeMarketLiveOrderFlow(result);
  } catch {
    return null;
  }
}

let subscribers = 0;
let stopRealtime: (() => void) | null = null;
let reconcileTimer: number | null = null;
let liveOrderTimer: number | null = null;
let landingHubTimer: number | null = null;

function start() {
  const store = useHubStore.getState();
  void store.loadHub();
  void store.loadAdjustments();
  reconcileTimer = window.setInterval(() => {
    void useHubStore.getState().loadHub();
    void useHubStore.getState().loadAdjustments();
  }, RECONCILE_MS);

  // The order queue panel after fills and new orders: every few seconds at most, jittered so every
  // open /market tab doesn't refetch in the same instant (it was 400ms, i.e. ~2.5 requests a second
  // per tab while a batch filled).
  const refreshLiveOrders = () => {
    if (liveOrderTimer !== null) return;
    liveOrderTimer = window.setTimeout(() => {
      liveOrderTimer = null;
      void useHubStore.getState().loadLiveOrders();
    }, 3_000 + Math.random() * 2_000);
  };

  stopRealtime = onMarketEvent((payload) => {
    const type = String(payload.type || "");
    if (type === "market.trade_fills" && Array.isArray(payload.trades)) {
      // A batch landing, in one go: one update however many fills it holds.
      const landed = (payload.trades as Array<Record<string, unknown>>).map(normalizeMarketHubTrade).reverse();
      const fills = Number(payload.fills) || landed.length;
      const gross = Number(payload.gross_cash) || 0;
      const buy = Number(payload.buy_cash) || 0;
      useHubStore.setState((state) => {
        const key = landed.length ? batchKeyOf(landed[0].ts) : null;
        const known = key === null ? null : state.batchTotals[key];
        const batchTotals = key === null ? state.batchTotals : { ...state.batchTotals, [key]: { fills: (known?.fills ?? 0) + fills, gross: (known?.gross ?? 0) + gross, buy: (known?.buy ?? 0) + buy } };
        // The queue is what just filled; the refetch below brings back anything placed since.
        const liveOrders = state.liveOrders && {
          ...state.liveOrders,
          next_execute_after: null,
          pending_count: 0,
          pending_buy_count: 0,
          pending_sell_count: 0,
          pending_buy_quantity: 0,
          pending_sell_quantity: 0,
          assets: [],
        };
        // Fewer rows than fills: those rows and the older ones have a gap between them, so start
        // over from these, and "load earlier" picks up right behind them.
        if (fills > landed.length) return { trades: landed, nextCursor: tradeCursor(landed.at(-1)), batchTotals, liveOrders, landedAt: Date.now() };
        const ids = new Set(state.trades.map((trade) => trade.id));
        const trades = [...landed.filter((trade) => !ids.has(trade.id)), ...state.trades];
        if (trades.length <= MAX_LIVE_TRADES) return { trades, batchTotals, liveOrders, landedAt: Date.now() };
        const kept = trades.slice(0, TRIM_TO);
        return { trades: kept, nextCursor: tradeCursor(kept[kept.length - 1]), batchTotals, liveOrders, landedAt: Date.now() };
      });
      refreshLiveOrders();
      // The activity windows (the last batch's trades, the hour's flow) only come from the server. Once per
      // batch, jittered: the hub is cached, and every open tab hears the landing at the same moment.
      if (landingHubTimer === null) {
        landingHubTimer = window.setTimeout(() => {
          landingHubTimer = null;
          void useHubStore.getState().loadHub();
        }, 1_000 + Math.random() * 3_000);
      }
      return;
    }
    if (type === "market.trade_fill" && payload.trade && typeof payload.trade === "object") {
      const trade = normalizeMarketHubTrade(payload.trade as Record<string, unknown>);
      useHubStore.setState((state) => {
        if (state.trades.some((item) => item.id === trade.id)) return state;
        const trades = [trade, ...state.trades];
        if (trades.length <= MAX_LIVE_TRADES) return { trades };
        // A tab left open through a busy day would otherwise keep every fill in memory (and every
        // panel re-reads the whole list on each one). Keep the newest; "load earlier" picks up
        // from the oldest kept.
        const kept = trades.slice(0, TRIM_TO);
        return { trades: kept, nextCursor: tradeCursor(kept[kept.length - 1]) };
      });
      refreshLiveOrders();
      return;
    }
    if (type === "market.live_order_queued" || type === "market.live_order_rejected" || type === "market.live_order_cancelled") {
      const order = payload.order && typeof payload.order === "object" ? (payload.order as Record<string, unknown>) : null;
      const side = String(order?.side || "").toLowerCase();
      const symbol = String(order?.symbol || "").toUpperCase();
      if (type === "market.live_order_queued" && symbol && (side === "buy" || side === "sell")) {
        useHubStore.setState({ lastFlash: { symbol, side, at: Date.now() } });
      }
      refreshLiveOrders();
      return;
    }
    if (type === "market.adjustments_applied") {
      void useHubStore.getState().loadAdjustments();
      return;
    }
    if (type === "market.settlement_completed") {
      void useHubStore.getState().loadHub();
    }
  });
}

function stop() {
  stopRealtime?.();
  stopRealtime = null;
  if (reconcileTimer !== null) window.clearInterval(reconcileTimer);
  reconcileTimer = null;
  if (liveOrderTimer !== null) window.clearTimeout(liveOrderTimer);
  liveOrderTimer = null;
  if (landingHubTimer !== null) window.clearTimeout(landingHubTimer);
  landingHubTimer = null;
}

/** Subscribe a view to the live hub. Loads once, stays live while any view is mounted. */
export function useMarketHub() {
  useEffect(() => {
    subscribers += 1;
    if (subscribers === 1) start();
    return () => {
      subscribers -= 1;
      if (subscribers === 0) stop();
    };
  }, []);
}
