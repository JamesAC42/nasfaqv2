"use client";

import { create } from "zustand";
import { useMomentStore } from "@/app/stores/moment-store";
import { apiFetch } from "@/app/lib/api";
import {
  normalizeAsset,
  normalizeCandles,
  normalizeMarketIndex,
  normalizeMarketHubTrade,
  normalizeMarketStatus,
  normalizeStats,
  normalizeTrades,
  normalizeTickReasons,
  normalizeTreasury,
} from "@/app/lib/normalizers";
import { getMarketClock } from "@/app/lib/market-clock";
import { releaseHeldBack } from "@/app/lib/supply-hold";
import { getMarketWsUrl } from "@/app/lib/ws";
import { useAuthStore } from "@/app/stores/auth-store";
import { useProfileStore } from "@/app/stores/profile-store";
import type { AssetDetailBundle, DailyReport, MarketAsset, MarketHubTrade, MarketIndexBundle, MarketStatus, TradeRow } from "@/app/lib/types";

const detailCache = new Map<string, AssetDetailBundle>();
let activeDetailRequestId = 0;
let wsRef: WebSocket | null = null;
let reconnectTimer: number | null = null;
let indexRefreshTimer: number | null = null;
let overviewRefreshTimer: number | null = null;
let tradingStateRefreshTimer: number | null = null;
let reconnectAttempt = 0;
let realtimeDisposed = false;
/** When this tab last heard a tick land (market.adjustments_applied). */
let lastTickEventAt = 0;
let tickWatchdog: number | null = null;
let lastIndexFetchStartedAt = 0;
let activeIndexRequest: Promise<void> | null = null;

const INDEX_REFRESH_STALE_MS = 5 * 60_000;
/** Back after this long in the background: refetch the board, in case pushes were missed meanwhile. */
const AWAY_REFETCH_MS = 30_000;
/** A tick this late (plus jitter) that never reached this tab means its socket is dead. */
const TICK_GRACE_MS = 3 * 60_000;

// Raw websocket payloads, for views that keep their own derived state (the market hub).
type MarketEventListener = (payload: Record<string, unknown>) => void;
const marketEventListeners = new Set<MarketEventListener>();
export function onMarketEvent(listener: MarketEventListener) {
  marketEventListeners.add(listener);
  return () => {
    marketEventListeners.delete(listener);
  };
}

function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function tradeToDetailRow(trade: MarketHubTrade): TradeRow {
  return {
    id: trade.id,
    ts: trade.ts,
    side: trade.side,
    price: trade.price,
    quantity: trade.quantity,
    gross_cash: trade.gross_cash,
  };
}

function mergeDetailTrades(current: TradeRow[], trade: MarketHubTrade) {
  const next = [tradeToDetailRow(trade), ...current.filter((item) => item.id !== trade.id)];
  return next.slice(0, Math.max(10, current.length || 10));
}

function patchAssetFromTrade(asset: MarketAsset, payload: Record<string, unknown>) {
  const quote = (payload.quote && typeof payload.quote === "object" ? payload.quote : {}) as Record<string, unknown>;
  const trade = (payload.trade && typeof payload.trade === "object" ? payload.trade : {}) as Record<string, unknown>;
  const symbol = String(quote.symbol || trade.symbol || "").toUpperCase();
  if (!symbol || asset.symbol.toUpperCase() !== symbol) return asset;
  const nextMidPrice = toNumber(quote.mid_price) ?? asset.current_mid_price;
  const todayOpenPrice = asset.previous_settlement_mid_price;

  return {
    ...asset,
    current_mid_price: nextMidPrice,
    market_price: nextMidPrice ?? asset.market_price,
    current_bid_price: toNumber(quote.bid_price) ?? asset.current_bid_price,
    current_ask_price: toNumber(quote.ask_price) ?? asset.current_ask_price,
    current_premium_pct: null,
    premium_discount_pct: null,
    ...supplyFromQuote(asset, quote),
    volume_24h: (asset.volume_24h ?? 0) + (toNumber(trade.quantity) ?? 0),
    move_24h_pct: nextMidPrice !== null && todayOpenPrice !== null && todayOpenPrice !== 0
      ? (nextMidPrice - todayOpenPrice) / todayOpenPrice
      : asset.move_24h_pct,
  };
}

/** Supply after a fill (the fill event carries it): held, left for sale, sold out, held back for the next tick. */
function supplyFromQuote(asset: MarketAsset, quote: Record<string, unknown>): Partial<MarketAsset> {
  const forSale = toNumber(quote.shares_for_sale);
  if (forSale === null) return {};
  const state = quote.trading_state === "buyback" ? "buyback" : "open";
  return {
    shares_for_sale: forSale,
    circulating_supply: toNumber(quote.circulating_supply) ?? asset.circulating_supply,
    trading_state: state,
    sold_out: state === "open" && forSale <= 0,
    ...("held_back" in quote ? { held_back: toNumber(quote.held_back) ?? 0, held_back_until: typeof quote.held_back_until === "string" ? quote.held_back_until : null } : {}),
  };
}

function patchAssetFromQuote(asset: MarketAsset, quote: Record<string, unknown>) {
  const symbol = String(quote.symbol || "").toUpperCase();
  if (!symbol || asset.symbol.toUpperCase() !== symbol) return asset;
  const nextMidPrice = toNumber(quote.mid_price) ?? asset.current_mid_price;
  const todayOpenPrice = asset.previous_settlement_mid_price;

  return {
    ...asset,
    current_mid_price: nextMidPrice,
    market_price: nextMidPrice ?? asset.market_price,
    current_bid_price: toNumber(quote.bid_price) ?? asset.current_bid_price,
    current_ask_price: toNumber(quote.ask_price) ?? asset.current_ask_price,
    current_premium_pct: null,
    premium_discount_pct: null,
    ...supplyFromQuote(asset, quote),
    move_24h_pct: nextMidPrice !== null && todayOpenPrice !== null && todayOpenPrice !== 0
      ? (nextMidPrice - todayOpenPrice) / todayOpenPrice
      : asset.move_24h_pct,
  };
}

function patchAssetFromSettlement(asset: MarketAsset, incoming: MarketAsset) {
  if (asset.symbol.toUpperCase() !== incoming.symbol.toUpperCase()) return asset;
  return {
    ...asset,
    current_fair_value: null,
    base_rate: null,
    current_mid_price: incoming.current_mid_price,
    market_price: incoming.market_price ?? incoming.current_mid_price,
    previous_settlement_mid_price: incoming.previous_settlement_mid_price,
    pre_settlement_mid_price: incoming.pre_settlement_mid_price,
    current_bid_price: incoming.current_bid_price,
    current_ask_price: incoming.current_ask_price,
    current_premium_pct: null,
    premium_discount_pct: null,
    current_daily_emission: incoming.current_daily_emission,
    treasury_supply: incoming.treasury_supply,
    circulating_supply: incoming.circulating_supply,
    latest_snapshot_date: incoming.latest_snapshot_date,
    volume_24h: incoming.volume_24h ?? asset.volume_24h,
    move_24h_pct: incoming.move_24h_pct ?? asset.move_24h_pct,
  };
}

function patchStatusFromTrade(current: MarketStatus | null, statusPayload: Record<string, unknown>): MarketStatus {
  return {
    trading_status: current?.trading_status || (statusPayload.is_trading_open ? "open" : "settling"),
    is_trading_open: Boolean(statusPayload.is_trading_open),
    active_phase: current?.active_phase || "idle",
    trading_message: current?.trading_message || null,
    current_market_date: statusPayload.current_market_date ? String(statusPayload.current_market_date) : current?.current_market_date || null,
    current_cycle_started_at: current?.current_cycle_started_at || null,
    current_cycle_updated_at: current?.current_cycle_updated_at || null,
    last_settlement_market_date: statusPayload.last_settlement_market_date ? String(statusPayload.last_settlement_market_date) : current?.last_settlement_market_date || null,
    last_settlement_completed_at: current?.last_settlement_completed_at || null,
    next_scheduled_settlement_at: current?.next_scheduled_settlement_at || null,
    last_cycle_error: current?.last_cycle_error || null,
    updated_at: current?.updated_at || null,
  };
}

type FetchMarketIndexesOptions = {
  force?: boolean;
  silent?: boolean;
};

function scheduleIndexRefresh(fetchMarketIndexes: (options?: FetchMarketIndexesOptions) => Promise<void>, hasIndexes: boolean) {
  if (!hasIndexes || typeof window === "undefined" || indexRefreshTimer !== null) return;
  indexRefreshTimer = window.setTimeout(() => {
    indexRefreshTimer = null;
    void fetchMarketIndexes({ silent: true });
  }, 750);
}

// How soon to refetch the board (assets + daily report + status) after a market event. Fills are
// already patched into the board from the event itself, so they only need a slow reconcile (volume,
// sparklines); every open tab doing a full refetch ~1s after every fill was the site's biggest load.
// The jitter spreads tabs out so they don't all hit the API in the same instant.
const RECONCILE_AFTER_FILL_MS = 20_000;
const RECONCILE_JITTER_MS = 10_000;
const REFRESH_SOON_MS = 700;
let overviewRefreshDue = 0;
let hasConnectedOnce = false;

function scheduleOverviewRefresh(refreshOverview: () => Promise<void>, { soon = false }: { soon?: boolean } = {}) {
  if (typeof window === "undefined") return;
  const delay = soon ? REFRESH_SOON_MS + Math.random() * 2_000 : RECONCILE_AFTER_FILL_MS + Math.random() * RECONCILE_JITTER_MS;
  const due = Date.now() + delay;
  if (overviewRefreshTimer !== null) {
    if (due >= overviewRefreshDue) return; // one already coming sooner
    window.clearTimeout(overviewRefreshTimer);
  }
  overviewRefreshDue = due;
  overviewRefreshTimer = window.setTimeout(() => {
    overviewRefreshTimer = null;
    overviewRefreshDue = 0;
    void refreshOverview();
  }, delay);
}

function eventUserId(payload: Record<string, unknown>) {
  const trade = payload.trade && typeof payload.trade === "object" ? payload.trade as Record<string, unknown> : null;
  const order = payload.order && typeof payload.order === "object" ? payload.order as Record<string, unknown> : null;
  const parsed = Number(trade?.user_id ?? order?.user_id ?? payload.user_id);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function scheduleTradingStateRefresh(payload: Record<string, unknown>) {
  const userId = useAuthStore.getState().user?.id || null;
  if (!userId || eventUserId(payload) !== userId) return;
  refreshTradingStateSoon();
}

function refreshTradingStateSoon() {
  if (typeof window === "undefined" || tradingStateRefreshTimer !== null) return;

  tradingStateRefreshTimer = window.setTimeout(() => {
    tradingStateRefreshTimer = null;
    void useProfileStore.getState().refreshTradingState();
  }, 400);
}

type MarketState = {
  assets: MarketAsset[];
  report: DailyReport | null;
  marketStatus: MarketStatus | null;
  selectedSymbol: string;
  selectedUnit: string;
  detail: AssetDetailBundle | null;
  marketIndexes: MarketIndexBundle[];
  isLoadingOverview: boolean;
  isLoadingDetail: boolean;
  isLoadingIndex: boolean;
  error: string | null;
  setSelectedSymbol: (symbol: string) => void;
  setSelectedUnit: (unit: string) => void;
  refreshOverview: () => Promise<void>;
  fetchMarketIndexes: (options?: FetchMarketIndexesOptions) => Promise<void>;
  fetchAssetDetail: (symbol: string) => Promise<void>;
  connectRealtime: () => () => void;
  clearDetail: () => void;
};

export const useMarketStore = create<MarketState>((set, get) => ({
  assets: [],
  report: null,
  marketStatus: null,
  selectedSymbol: "",
  selectedUnit: "all",
  detail: null,
  marketIndexes: [],
  isLoadingOverview: true,
  isLoadingDetail: false,
  isLoadingIndex: false,
  error: null,
  setSelectedSymbol: (symbol) => set({ selectedSymbol: symbol }),
  setSelectedUnit: (unit) => set({ selectedUnit: unit }),
  refreshOverview: async () => {
    set({ isLoadingOverview: true, error: null });
    try {
      const [assetsResult, reportResult, statusResult] = await Promise.allSettled([
        apiFetch<Record<string, unknown>[]>("/api/market/assets"),
        apiFetch<DailyReport>("/api/market/report/daily/latest"),
        apiFetch<Record<string, unknown>>("/api/market/status"),
      ]);

      if (assetsResult.status !== "fulfilled") {
        throw assetsResult.reason;
      }
      if (statusResult.status !== "fulfilled") {
        throw statusResult.reason;
      }

      const assets = assetsResult.value.map(normalizeAsset);
      const nextSymbol = get().selectedSymbol || assets[0]?.symbol || "";

      set({
        assets,
        report: reportResult.status === "fulfilled" ? reportResult.value : null,
        marketStatus: normalizeMarketStatus(statusResult.value),
        selectedSymbol: assets.some((asset) => asset.symbol === nextSymbol) ? nextSymbol : assets[0]?.symbol || "",
      });
    } catch (error) {
      set({ error: String((error as Error).message || error) });
    } finally {
      set({ isLoadingOverview: false });
    }
  },
  fetchMarketIndexes: async (options = {}) => {
    if (activeIndexRequest) return activeIndexRequest;

    const hasExistingIndexes = get().marketIndexes.length > 0;
    const now = Date.now();
    if (!options.force && hasExistingIndexes && now - lastIndexFetchStartedAt < INDEX_REFRESH_STALE_MS) {
      return;
    }

    lastIndexFetchStartedAt = now;
    if (!options.silent) set({ isLoadingIndex: true, error: null });

    activeIndexRequest = (async () => {
      try {
        const result = await apiFetch<Record<string, unknown>[]>(
          "/api/market/indexes/overview?group_by=unit&range=1y&weighting=equal"
        );
        set({ marketIndexes: result.map(normalizeMarketIndex), error: null });
      } catch (error) {
        set({
          ...(hasExistingIndexes ? {} : { marketIndexes: [] }),
          error: String((error as Error).message || error),
        });
      } finally {
        if (!options.silent) set({ isLoadingIndex: false });
        activeIndexRequest = null;
      }
    })();

    return activeIndexRequest;
  },
  fetchAssetDetail: async (symbol) => {
    if (!symbol) {
      activeDetailRequestId += 1;
      set({ detail: null, isLoadingDetail: false });
      return;
    }

    const cacheKey = symbol.trim().toUpperCase();
    const cachedDetail = detailCache.get(cacheKey) || null;

    if (cachedDetail) {
      set({ detail: cachedDetail, isLoadingDetail: false, error: null });
      return;
    }

    const requestId = ++activeDetailRequestId;
    set({ detail: null, isLoadingDetail: true, error: null });
    try {
      const [stats, candles, trades, treasury] = await Promise.all([
        apiFetch<{ stats: Array<Record<string, unknown>> }>(`/api/market/assets/${cacheKey}/stats?range=1y`),
        Promise.all([
          apiFetch<{ candles: Array<Record<string, unknown>> }>(`/api/market/assets/${cacheKey}/candles?interval=1d&range=1y`),
          apiFetch<{ candles: Array<Record<string, unknown>> }>(`/api/market/assets/${cacheKey}/candles?interval=1h&range=24h`),
        ]),
        apiFetch<{ trades: Array<Record<string, unknown>> }>(`/api/market/assets/${cacheKey}/trades?limit=10`),
        apiFetch<Record<string, unknown>>(`/api/market/assets/${cacheKey}/treasury`),
      ]);

      const nextDetail = {
        stats: normalizeStats(stats.stats),
        daily_candles: normalizeCandles(candles[0].candles),
        intraday_candles: normalizeCandles(candles[1].candles),
        trades: normalizeTrades(trades.trades),
        treasury: normalizeTreasury(treasury),
      };

      detailCache.set(cacheKey, nextDetail);
      if (requestId !== activeDetailRequestId) return;

      set({ detail: nextDetail });
    } catch (error) {
      if (requestId !== activeDetailRequestId) return;
      set({
        detail: null,
        error: String((error as Error).message || error),
      });
    } finally {
      if (requestId === activeDetailRequestId) {
        set({ isLoadingDetail: false });
      }
    }
  },
  connectRealtime: () => {
    if (typeof window === "undefined") return () => {};
    if (wsRef) return () => {};

    const wsUrl = getMarketWsUrl();
    if (!wsUrl) return () => {};
    realtimeDisposed = false;

    const connect = () => {
      if (realtimeDisposed || wsRef) return;
      wsRef = new WebSocket(wsUrl);

      wsRef.onopen = () => {
        // A reconnect may have missed fills, ticks or a settlement: refetch the board (jittered, so a
        // whole site reconnecting after a deploy doesn't arrive at once). The first connect doesn't
        // need it; the page loads the board itself.
        if (hasConnectedOnce) scheduleOverviewRefresh(get().refreshOverview, { soon: true });
        hasConnectedOnce = true;
        reconnectAttempt = 0;
        try {
          wsRef?.send(JSON.stringify({ type: "hello", bundles: true }));
        } catch {}
      };

      const handlePayload = (payload: Record<string, unknown>) => {
        marketEventListeners.forEach((listener) => {
          try {
            listener(payload);
          } catch {}
        });

        if (payload.type === "market.trade_fill") {
          const trade = normalizeMarketHubTrade((payload.trade || {}) as Record<string, unknown>);
          const cacheKey = trade.symbol.trim().toUpperCase();
          if (cacheKey) detailCache.delete(cacheKey);

          set((state) => {
            const detailMatches = state.detail && state.selectedSymbol.trim().toUpperCase() === cacheKey;
            const statusPayload = payload.market_status && typeof payload.market_status === "object"
              ? payload.market_status as Record<string, unknown>
              : null;
            return {
              assets: state.assets.map((asset) => patchAssetFromTrade(asset, payload)),
              marketStatus: statusPayload ? patchStatusFromTrade(state.marketStatus, statusPayload) : state.marketStatus,
              detail: detailMatches
                ? {
                    ...state.detail!,
                    trades: mergeDetailTrades(state.detail!.trades, trade),
                  }
                : state.detail,
            };
          });
          scheduleIndexRefresh(get().fetchMarketIndexes, get().marketIndexes.length > 0);
          scheduleOverviewRefresh(get().refreshOverview);
          scheduleTradingStateRefresh(payload);
          return;
        }

        // A batch landing: every stock it touched moves to its last quote, once.
        if (payload.type === "market.trade_fills") {
          useMomentStore.getState().noteBatch();
          const quotes = new Map(
            (Array.isArray(payload.quotes) ? (payload.quotes as Array<Record<string, unknown>>) : []).map((quote) => [String(quote.symbol || "").toUpperCase(), quote]),
          );
          quotes.forEach((_quote, symbol) => detailCache.delete(symbol));
          const statusPayload = payload.market_status && typeof payload.market_status === "object" ? (payload.market_status as Record<string, unknown>) : null;

          set((state) => ({
            assets: state.assets.map((asset) => {
              const quote = quotes.get(asset.symbol.toUpperCase());
              return quote ? { ...patchAssetFromQuote(asset, quote), volume_24h: (asset.volume_24h ?? 0) + (toNumber(quote.volume_shares) ?? 0) } : asset;
            }),
            marketStatus: statusPayload ? patchStatusFromTrade(state.marketStatus, statusPayload) : state.marketStatus,
            detail: quotes.has(state.selectedSymbol.trim().toUpperCase()) ? null : state.detail,
          }));
          scheduleIndexRefresh(get().fetchMarketIndexes, get().marketIndexes.length > 0);
          scheduleOverviewRefresh(get().refreshOverview);
          // A big landing only names its newest fills, so anyone with orders in the queue checks theirs.
          const userId = useAuthStore.getState().user?.id || null;
          if (userId && useProfileStore.getState().pendingLiveOrders.length) refreshTradingStateSoon();
          return;
        }

        if (payload.type === "market.snapshot") {
          const assets = Array.isArray(payload.assets)
            ? (payload.assets as Array<Record<string, unknown>>).map(normalizeAsset)
            : [];
          const status = payload.status && typeof payload.status === "object"
            ? normalizeMarketStatus(payload.status as Record<string, unknown>)
            : null;

          if (assets.length || status) {
            set((state) => {
              const nextSymbol = state.selectedSymbol || assets[0]?.symbol || "";
              return {
                assets: assets.length ? assets : state.assets,
                marketStatus: status || state.marketStatus,
                selectedSymbol: assets.length && !assets.some((asset) => asset.symbol === nextSymbol)
                  ? assets[0]?.symbol || ""
                  : nextSymbol,
              };
            });
          }
          scheduleIndexRefresh(get().fetchMarketIndexes, get().marketIndexes.length > 0);
          return;
        }

        if (payload.type === "market.status_update") {
          const status = payload.status && typeof payload.status === "object"
            ? normalizeMarketStatus(payload.status as Record<string, unknown>)
            : null;
          if (status) set({ marketStatus: status });
          return;
        }

        if (payload.type === "market.adjustments_applied") {
          lastTickEventAt = Date.now();
          useMomentStore.getState().pushTick(payload);
          const quotes = Array.isArray(payload.quotes)
            ? payload.quotes as Array<Record<string, unknown>>
            : [];
          const changedSymbols = new Set(quotes.map((quote) => String(quote.symbol || "").toUpperCase()).filter(Boolean));
          changedSymbols.forEach((symbol) => detailCache.delete(symbol));
          // The tick itself (its move and why), for the stocks table's Last tick column.
          const landed = new Map(
            (Array.isArray(payload.adjustments) ? (payload.adjustments as Array<Record<string, unknown>>) : []).map((item) => [String(item.symbol || "").toUpperCase(), item])
          );

          // Shares sold before this tick are on sale again (the supply hold): every stock, ticked or not.
          const tickNow = Date.now();
          set((state) => ({
            assets: state.assets.map((stored) => {
              const asset = releaseHeldBack(stored, tickNow);
              const quote = quotes.find((item) => String(item.symbol || "").toUpperCase() === asset.symbol.toUpperCase());
              const patched = quote ? patchAssetFromQuote(asset, quote) : asset;
              const tick = landed.get(asset.symbol.toUpperCase());
              return tick
                ? {
                    ...patched,
                    latest_adjustment: {
                      interval_key: String(tick.interval_key || ""),
                      scheduled_at: null,
                      applied_at: typeof payload.at === "string" ? payload.at : new Date().toISOString(),
                      base_rate: null,
                      price_before: toNumber(tick.price_before),
                      price_after: toNumber(tick.price_after),
                      market_date: tick.market_date ? String(tick.market_date).slice(0, 10) : null,
                      reasons: normalizeTickReasons(tick.reasons),
                    },
                  }
                : patched;
            }),
            detail: changedSymbols.has(state.selectedSymbol.trim().toUpperCase()) ? null : state.detail,
          }));

          // (No asset-detail refetch here: nothing on the site reads the store's detail, and every
          // open tab refetching five endpoints at the same tick was a thundering herd.)
          scheduleIndexRefresh(get().fetchMarketIndexes, get().marketIndexes.length > 0);
          return;
        }

        if (payload.type === "market.live_order_queued" || payload.type === "market.live_order_rejected" || payload.type === "market.live_order_cancelled") {
          scheduleOverviewRefresh(get().refreshOverview);
          scheduleTradingStateRefresh(payload);
          return;
        }

        // Dividends, fees, new max shares and buybacks: refetch the board and the player's portfolio
        // (their cash, and how many of their shares a new buyback's offer pays on), spread out.
        if (payload.type === "market.weekly_evaluation") {
          scheduleOverviewRefresh(get().refreshOverview, { soon: true });
          if (useAuthStore.getState().user) window.setTimeout(() => void useProfileStore.getState().refreshTradingState(), REFRESH_SOON_MS + Math.random() * 2_000);
          return;
        }

        if (payload.type === "market.settlement_completed") {
          const incomingAssets = Array.isArray(payload.assets)
            ? (payload.assets as Array<Record<string, unknown>>).map(normalizeAsset)
            : [];
          const bySymbol = new Map(incomingAssets.map((asset) => [asset.symbol.toUpperCase(), asset]));
          incomingAssets.forEach((asset) => detailCache.delete(asset.symbol.toUpperCase()));

          set((state) => {
            const selectedIncoming = bySymbol.get(state.selectedSymbol.trim().toUpperCase()) || null;
            return {
              assets: state.assets.map((asset) => {
                const incoming = bySymbol.get(asset.symbol.toUpperCase());
                return incoming ? patchAssetFromSettlement(asset, incoming) : asset;
              }),
              // The new report's targets are secret; keep the last revealed ones until the refetch below.
              report:
                payload.report && typeof payload.report === "object"
                  ? { ...(payload.report as DailyReport), revealed_targets: state.report?.revealed_targets ?? null }
                  : state.report,
              detail: selectedIncoming ? null : state.detail,
            };
          });

          void get().fetchMarketIndexes({ force: true, silent: true });
          // Buybacks can end at the Open; the settlement event doesn't carry supply, so refetch the board.
          scheduleOverviewRefresh(get().refreshOverview, { soon: true });
          void apiFetch<DailyReport>("/api/market/report/daily/latest")
            .then((report) => set({ report }))
            .catch(() => {});
          // (No asset-detail refetch here: nothing on the site reads the store's detail, and every
          // open tab refetching five endpoints at the same tick was a thundering herd.)
        }
      };

      wsRef.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data || "{}")) as Record<string, unknown>;
          // Events that land within ~100ms of each other arrive as one bundle.
          const payloads = parsed.type === "market.bundle" && Array.isArray(parsed.events) ? (parsed.events as Array<Record<string, unknown>>) : [parsed];
          for (const payload of payloads) {
            try {
              handlePayload(payload);
            } catch {
              // one bad event doesn't stop the rest
            }
          }
        } catch {
          // Ignore malformed websocket payloads; the next HTTP refresh will reconcile.
        }
      };

      wsRef.onclose = () => {
        wsRef = null;
        if (realtimeDisposed) return;
        reconnectAttempt += 1;
        // Jittered, so a whole site dropped by a deploy doesn't reconnect in the same second.
        reconnectTimer = window.setTimeout(connect, Math.min(15_000, 1_000 * reconnectAttempt) * (0.5 + Math.random()));
      };

      wsRef.onerror = () => {
        try {
          wsRef?.close();
        } catch {}
      };
    };

    connect();

    // Pushes only reach a tab whose socket is alive. A tab in the background gets throttled or frozen,
    // and after a sleep or a network change its socket can die without closing, so nothing reconnects
    // or refetches: the tab sits on whatever it last heard (the new day's opening prices, all at 0%,
    // if that was the settlement). So catch up when it's looked at again, and when a tick it should
    // have heard never came.
    const catchUp = () => {
      if (realtimeDisposed) return;
      scheduleOverviewRefresh(get().refreshOverview, { soon: true });
      if (!wsRef) {
        if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
        reconnectAttempt = 0;
        connect();
      }
    };
    let hiddenAt = document.hidden ? Date.now() : null;
    const onVisibility = () => {
      if (document.hidden) {
        hiddenAt = Date.now();
        return;
      }
      const away = hiddenAt === null ? 0 : Date.now() - hiddenAt;
      hiddenAt = null;
      if (away >= AWAY_REFETCH_MS) catchUp();
    };
    const onPageShow = (event: PageTransitionEvent) => {
      // Restored from the back/forward cache: everything since it was left is missing.
      if (event.persisted) catchUp();
    };
    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", catchUp);
    window.addEventListener("pageshow", onPageShow);

    const armTickWatchdog = () => {
      const tickAt = Date.now() + getMarketClock(Date.now()).secondsToNextTick * 1000;
      // Jittered, so if a tick is late for everyone the whole site doesn't refetch in the same second.
      const checkAt = tickAt + TICK_GRACE_MS + Math.random() * 60_000;
      tickWatchdog = window.setTimeout(() => {
        tickWatchdog = null;
        if (realtimeDisposed) return;
        if (lastTickEventAt < tickAt) {
          catchUp();
          // Recycle the socket too: it opened (or looks open) but isn't delivering.
          try {
            wsRef?.close();
          } catch {}
        }
        armTickWatchdog();
      }, Math.max(1_000, checkAt - Date.now()));
    };
    armTickWatchdog();

    return () => {
      realtimeDisposed = true;
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", catchUp);
      window.removeEventListener("pageshow", onPageShow);
      if (tickWatchdog !== null) {
        window.clearTimeout(tickWatchdog);
        tickWatchdog = null;
      }
      if (reconnectTimer !== null) {
        window.clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (indexRefreshTimer !== null) {
        window.clearTimeout(indexRefreshTimer);
        indexRefreshTimer = null;
      }
      if (tradingStateRefreshTimer !== null) {
        window.clearTimeout(tradingStateRefreshTimer);
        tradingStateRefreshTimer = null;
      }
      try {
        wsRef?.close();
      } catch {}
      wsRef = null;
    };
  },
  clearDetail: () => {
    activeDetailRequestId += 1;
    set({ detail: null, isLoadingDetail: false });
  },
}));
