"use client";

import { useEffect, useReducer } from "react";
import { apiFetch } from "@/app/lib/api";
import { normalizeMarketLiveOrderSummary } from "@/app/lib/normalizers";
import { onMarketEvent } from "@/app/stores/market-store";

/**
 * Buys already queued for a stock's next batch. Batches fill in the order orders were placed, so
 * these come before any order placed now: with 113 for sale and 95 queued, a new buy gets about 18.
 * Queued sells don't add to it: sold shares go back on sale only at the next tick.
 */
export type QueuedBuys = { shares: number; batchAt: number | null };

type Entry = { value: QueuedBuys | null; fetchedAt: number; inflight: Promise<void> | null; listeners: Set<() => void> };

// One request per stock, however many panels on the page show it.
const entries = new Map<string, Entry>();
const FRESH_MS = 1_000;
const POLL_MS = 20_000;

function entryOf(symbol: string): Entry {
  let entry = entries.get(symbol);
  if (!entry) {
    entry = { value: null, fetchedAt: 0, inflight: null, listeners: new Set() };
    entries.set(symbol, entry);
  }
  return entry;
}

function refresh(symbol: string): Promise<void> {
  const entry = entryOf(symbol);
  if (entry.inflight) return entry.inflight;
  if (Date.now() - entry.fetchedAt < FRESH_MS) return Promise.resolve();
  entry.inflight = apiFetch<Record<string, unknown>>(`/api/market/live-orders/summary?symbol=${encodeURIComponent(symbol)}&limit=1`, { cache: "no-store" })
    .then((result) => {
      const summary = normalizeMarketLiveOrderSummary(result);
      const at = summary.next_execute_after ? Date.parse(summary.next_execute_after) : Number.NaN;
      entry.value = { shares: Math.max(0, summary.pending_buy_quantity), batchAt: Number.isFinite(at) ? at : null };
      entry.fetchedAt = Date.now();
    })
    .catch(() => {})
    .finally(() => {
      entry.inflight = null;
      entry.listeners.forEach((listener) => listener());
    });
  return entry.inflight;
}

/** The stock's queued buys, kept current while mounted. Null until the first answer, or with no symbol. */
export function useQueuedBuys(symbol: string | null | undefined): QueuedBuys | null {
  const [, rerender] = useReducer((count: number) => count + 1, 0);
  const key = symbol ? symbol.toUpperCase() : null;
  useEffect(() => {
    if (!key) return;
    const entry = entryOf(key);
    entry.listeners.add(rerender);
    void refresh(key);
    const poll = window.setInterval(() => {
      if (document.visibilityState === "visible") void refresh(key);
    }, POLL_MS);
    // An order queued, cancelled or turned down on this stock changes the queue; a batch landing
    // empties it. Jittered: every open page hears the same event at once.
    let soon = 0;
    const stop = onMarketEvent((payload) => {
      const type = String(payload.type || "");
      const order = payload.order && typeof payload.order === "object" ? (payload.order as Record<string, unknown>) : null;
      const thisStock = type.startsWith("market.live_order_") && String(order?.symbol || "").toUpperCase() === key;
      if (!thisStock && type !== "market.trade_fills") return;
      if (soon) return;
      soon = window.setTimeout(() => {
        soon = 0;
        void refresh(key);
      }, 1_000 + Math.random() * 2_000);
    });
    return () => {
      entry.listeners.delete(rerender);
      window.clearInterval(poll);
      if (soon) window.clearTimeout(soon);
      stop();
    };
  }, [key]);
  return key ? entries.get(key)?.value ?? null : null;
}
