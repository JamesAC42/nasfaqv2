"use client";

import Link from "next/link";
import { OrderAllowanceMeter } from "@/app/components/trade/order-allowance";
import { memo, useEffect, useMemo, useState } from "react";
import { TickReasons } from "@/app/components/market/tick-reason";
import { Oshimark } from "@/app/components/common/oshimark";
import { compactMoney, DivBar, num, RankRow, Seg, toneClass, useAssetMap } from "@/app/components/market/bits";
import { FlowBars, MiniCandles } from "@/app/components/market/mini-charts";
import { apiFetch } from "@/app/lib/api";
import { axisCursor, flowAxis, slotFlow } from "@/app/lib/flow-slots.mjs";
import { formatCountdown, getMarketClock, MARKET_TIME_ZONE, TICKS } from "@/app/lib/market-clock";
import { useTimeFormat } from "@/app/lib/use-display-time";
import { normalizeCandles, normalizeLeaderboardResponse } from "@/app/lib/normalizers";
import { signedPct, timeAgo } from "@/app/lib/time";
import type { CandlePoint, MarketHubTrade, MarketLiveOrderFlow } from "@/app/lib/types";
import { useNow } from "@/app/lib/use-now";
import { useAuth } from "@/app/providers/auth-provider";
import { useMotion } from "@/app/providers/motion-provider";
import { useTheme } from "@/app/providers/theme-provider";
import { talentAccent } from "@/app/lib/talent-color";
import { batchKeyOf, fetchLiveOrderFlow, useHubStore } from "@/app/stores/hub-store";
import { useMarketStore } from "@/app/stores/market-store";
import { useProfileStore } from "@/app/stores/profile-store";
import ui from "@/app/components/market/market.module.scss";
import styles from "@/app/components/market/activity-tab.module.scss";

const BATCH_MS = 10 * 60 * 1000;
const WHALE = 1000;
const MEGA = 4000;
const PAGE_ROWS = 80;
// A batch lands all at once; its rows then wash down the tape, this many of them 16 ms apart, the rest
// together. Only how the rows appear: the fills are already in.
const LANDING_WAVE_ROWS = 40;

type Side = "all" | "buy" | "sell";
type Who = "all" | "friends" | "rivals" | "me";
type FlowMode = "current_tick" | "per_minute" | "cycles_24h";

const isBuy = (trade: MarketHubTrade) => trade.side.toLowerCase() === "buy";

function initials(name: string | null) {
  return (name || "anon").replace(/[^a-z0-9]/gi, "").slice(0, 2).toUpperCase() || "??";
}

function Avatar({ name, color }: { name: string | null; color: string | null }) {
  return (
    <span className={styles.ava} style={{ background: color || "var(--ink-4)" }} aria-hidden="true">
      {initials(name)}
    </span>
  );
}

// ── KPI strip ────────────────────────────────────────────────────────────
function Kpis({ trades }: { trades: MarketHubTrade[] }) {
  const hub = useHubStore((state) => state.hub);
  const windows = hub?.activity.windows;
  const recent = trades.slice(0, 200);
  const buyCash = recent.filter(isBuy).reduce((sum, trade) => sum + trade.gross_cash, 0);
  const allCash = recent.reduce((sum, trade) => sum + trade.gross_cash, 0);
  const buyPct = allCash ? (buyCash / allCash) * 100 : 50;
  const biggest = recent.reduce<MarketHubTrade | null>((best, trade) => (!best || trade.gross_cash > best.gross_cash ? trade : best), null);
  const batch = windows?.batch;
  const score = batch ? Math.min(100, Math.round(batch.trade_count * 3.2)) : null;
  return (
    <div className={ui.kstrip} style={{ "--cols": 5 } as React.CSSProperties}>
      <div>
        <span className={ui.label}>Activity intensity</span>
        <span className={ui.kv}>
          {score ?? "—"}
          <small className={styles.of}> /100</small>
        </span>
        <span className={ui.ks}>{batch ? `${batch.trade_count} trades · ${batch.trader_count} traders in the last batch` : "—"}</span>
      </div>
      <div>
        <span className={ui.label}>1 hour flow</span>
        <span className={ui.kv}>{compactMoney(windows?.["1h"].volume_cash)}</span>
        <span className={ui.ks}>{windows ? `${windows["1h"].trade_count.toLocaleString("en-US")} trades` : "—"}</span>
      </div>
      <div>
        <span className={ui.label}>Buy pressure</span>
        <div className={ui.pressure}>
          <i style={{ width: `${buyPct.toFixed(1)}%` }} />
        </div>
        <span className={ui.ks}>
          <span className={ui.up}>{buyPct.toFixed(0)}% buying</span> · <span className={ui.down}>{(100 - buyPct).toFixed(0)}% selling</span>
        </span>
      </div>
      <div>
        <span className={ui.label}>Biggest fill</span>
        <span className={`${ui.kv} ${biggest ? ui[isBuy(biggest) ? "up" : "down"] : ""}`}>{compactMoney(biggest?.gross_cash)}</span>
        <span className={ui.ks}>{biggest ? `${biggest.username ?? "anon"} · ${biggest.quantity} ${biggest.symbol}` : "—"}</span>
      </div>
      <div>
        <span className={ui.label}>24 hour crowd</span>
        <span className={ui.kv}>{windows ? windows["24h"].trader_count.toLocaleString("en-US") : "—"}</span>
        <span className={ui.ks}>{windows ? `${windows["24h"].asset_count} stocks touched · ${windows["24h"].trade_count.toLocaleString("en-US")} fills` : "—"}</span>
      </div>
    </div>
  );
}

// ── The queue: pending live orders, per stock ────────────────────────────
function Queue() {
  const tf = useTimeFormat();
  const now = useNow();
  const assets = useMarketStore((state) => state.assets);
  const paused = useMarketStore((state) => state.marketStatus?.trading_status === "manual_closed");
  const liveOrders = useHubStore((state) => state.liveOrders);
  const lastFlash = useHubStore((state) => state.lastFlash);
  const landedAt = useHubStore((state) => state.landedAt);
  const bySymbol = useAssetMap();
  const { calm } = useMotion();
  const [selected, setSelected] = useState<string | null>(null);
  const [mode, setMode] = useState<FlowMode>("current_tick");
  const [flow, setFlow] = useState<MarketLiveOrderFlow | null>(null);
  const [candles, setCandles] = useState<CandlePoint[]>([]);
  // The latest order flash shows until its 800ms are up.
  const [faded, setFaded] = useState<typeof lastFlash>(null);
  const flash = lastFlash && !calm && lastFlash !== faded ? { symbol: lastFlash.symbol, side: lastFlash.side, key: lastFlash.at } : null;

  useEffect(() => {
    if (!lastFlash || calm) return;
    const timer = window.setTimeout(() => setFaded(lastFlash), 800);
    return () => window.clearTimeout(timer);
  }, [calm, lastFlash]);

  useEffect(() => {
    let cancelled = false;
    const load = () => void fetchLiveOrderFlow(selected).then((result) => !cancelled && setFlow(result));
    load();
    const timer = window.setInterval(load, 20_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [selected, liveOrders?.generated_at]);

  useEffect(() => {
    let cancelled = false;
    const path = selected ? `/api/market/assets/${encodeURIComponent(selected)}/candles?interval=1h&range=24h` : "/api/market/candles?interval=1h&range=24h";
    apiFetch<{ candles?: Array<Record<string, unknown>> }>(path, { cache: "no-store" })
      .then((result) => !cancelled && setCandles(normalizeCandles(result.candles ?? [])))
      .catch(() => !cancelled && setCandles([]));
    return () => {
      cancelled = true;
    };
  }, [selected]);

  const perAsset = useMemo(() => new Map((liveOrders?.assets ?? []).map((entry) => [entry.symbol.toUpperCase(), entry])), [liveOrders]);
  // Busiest first, as of the last batch to land: the tiles stay where they are until the next one.
  const [order, setOrder] = useState<{ key: string; symbols: string[] }>({ key: "", symbols: [] });
  const orderKey = `${landedAt}:${assets.length}`;
  if (assets.length && order.key !== orderKey) {
    setOrder({ key: orderKey, symbols: [...assets].sort((a, b) => (b.volume_24h ?? 0) - (a.volume_24h ?? 0)).map((asset) => asset.symbol.toUpperCase()) });
  }
  const coins = useMemo(() => order.symbols.flatMap((symbol) => bySymbol.get(symbol) ?? []), [bySymbol, order.symbols]);
  const maxQty = Math.max(1, ...[...perAsset.values()].map((entry) => entry.pending_buy_quantity + entry.pending_sell_quantity));
  const clock = now ? getMarketClock(now) : null;
  const executeAt = liveOrders?.next_execute_after ? new Date(liveOrders.next_execute_after) : clock?.nextBatchAt ?? null;
  const secondsLeft = executeAt && now ? Math.max(0, Math.ceil((executeAt.getTime() - now) / 1000)) : clock?.secondsToNextBatch ?? 0;
  const elapsed = Math.min(1, Math.max(0, 1 - secondsLeft / 600));

  const total = {
    buyQty: liveOrders?.pending_buy_quantity ?? 0,
    sellQty: liveOrders?.pending_sell_quantity ?? 0,
    buyN: liveOrders?.pending_buy_count ?? 0,
    sellN: liveOrders?.pending_sell_count ?? 0,
    n: liveOrders?.pending_count ?? 0,
  };
  const buyPct = total.buyQty + total.sellQty ? (total.buyQty / (total.buyQty + total.sellQty)) * 100 : 50;
  const pick = selected ? perAsset.get(selected) : null;
  const stats = selected
    ? { buyQty: pick?.pending_buy_quantity ?? 0, sellQty: pick?.pending_sell_quantity ?? 0, n: pick?.pending_count ?? 0 }
    : { buyQty: total.buyQty, sellQty: total.sellQty, n: total.n };
  const asset = selected ? bySymbol.get(selected) : null;
  // An empty queue has no pending flow, whatever the last fetch said (a batch just took it). Right
  // after picking another stock, the last fetch is still the old one's: nothing until the new one lands.
  const flowIsPick = (flow?.symbol?.toUpperCase() ?? null) === (selected?.toUpperCase() ?? null);
  const points = (mode === "current_tick" && !stats.n) || !flowIsPick ? [] : (flow?.[mode] ?? []);
  // Every window on its own time axis, so a lone minute of orders is one slim bar where it happened.
  const axis = now === null ? null : flowAxis(mode, { now, executeAt: executeAt?.getTime() ?? null });
  const slots = axis ? slotFlow(points, axis) : [];
  // The batch's totals are the queue's (the stats above); another window's are its bars.
  const flowTotals =
    mode === "current_tick"
      ? { buy: stats.buyQty, sell: stats.sellQty }
      : slots.reduce((sum, slot) => ({ buy: sum.buy + slot.buy, sell: sum.sell + slot.sell }), { buy: 0, sell: 0 });
  const flowSum = flowTotals.buy + flowTotals.sell;
  const flowBuyPct = flowSum ? Math.round((flowTotals.buy / flowSum) * 100) : 0;
  const flowSplit = !flowTotals.sell ? (
    <span className={ui.up}>ALL BUYS</span>
  ) : !flowTotals.buy ? (
    <span className={ui.down}>ALL SELLS</span>
  ) : (
    <span title={`${flowBuyPct}% buying, ${100 - flowBuyPct}% selling`}>
      <span className={ui.up}>{flowBuyPct}%</span> · <span className={ui.down}>{100 - flowBuyPct}%</span>
    </span>
  );
  const axisEnds =
    mode === "current_tick"
      ? [axis ? tf.clock(axis.start, { label: false }) : "", executeAt ? `BATCH ${tf.clock(executeAt, { label: false })}` : "BATCH"]
      : mode === "per_minute"
        ? ["1H AGO", "NOW"]
        : ["24H AGO", "NEXT BATCH"];

  return (
    <section className={styles.queue} aria-label="Order queue">
      <div className={styles.qHead} suppressHydrationWarning>
        <div className={styles.when}>
          <small>NEXT BATCH</small>
          {paused ? "HELD" : executeAt ? tf.clock(executeAt) : "--:--"}
        </div>
        <div className={styles.cnt}>
          <small>LANDS IN</small>
          {paused ? "on resume" : formatCountdown(secondsLeft, { withHours: false })}
        </div>
        <div className={styles.pr}>
          <div className={ui.pressure}>
            <i style={{ width: `${buyPct.toFixed(1)}%` }} />
          </div>
          <p>
            <span className={ui.up}>
              BUY {total.buyN} orders · {total.buyQty.toLocaleString("en-US")} sh
            </span>
            <span>{total.n} queued</span>
            <span className={ui.down}>
              SELL {total.sellN} orders · {total.sellQty.toLocaleString("en-US")} sh
            </span>
          </p>
        </div>
        <div className={styles.bar}>
          <i style={{ width: `${(elapsed * 100).toFixed(1)}%` }} />
        </div>
      </div>
      <div className={styles.qBody}>
        <div className={styles.coins} role="group" aria-label="Queued orders by stock">
          <button type="button" className={`${styles.coin} ${styles.all}`} aria-pressed={selected === null} onClick={() => setSelected(null)}>
            ALL <small>{(total.buyQty + total.sellQty).toLocaleString("en-US")} sh</small>
          </button>
          {coins.map((coin) => {
            const entry = perAsset.get(coin.symbol.toUpperCase());
            const qty = entry ? entry.pending_buy_quantity + entry.pending_sell_quantity : 0;
            const side = !qty ? "" : entry!.pending_buy_quantity >= entry!.pending_sell_quantity ? styles.b : styles.s;
            const flashing = flash && flash.symbol === coin.symbol.toUpperCase() ? (flash.side === "buy" ? styles.fb : styles.fs) : "";
            return (
              <button
                key={flashing ? `${coin.symbol}-${flash!.key}` : coin.symbol}
                type="button"
                className={[styles.coin, side, qty ? "" : styles.dormant, flashing].filter(Boolean).join(" ")}
                style={{ "--w": (qty / maxQty).toFixed(2), "--br": (0.85 + Math.min(0.5, (qty / maxQty) * 0.5)).toFixed(2) } as React.CSSProperties}
                aria-pressed={selected === coin.symbol}
                title={`${coin.symbol} · ${entry ? `${entry.pending_buy_quantity} buy / ${entry.pending_sell_quantity} sell shares queued` : "nothing queued"}`}
                onClick={() => setSelected(coin.symbol)}
              >
                <Oshimark icon={coin.icon} symbol={coin.symbol} size={22} />
                {coin.symbol}
              </button>
            );
          })}
        </div>
        <div className={styles.panel}>
          <div className={styles.ph}>
            <div className={styles.id}>
              {asset ? (
                <Link href={`/stocks/${encodeURIComponent(asset.symbol)}`} className={styles.idLink}>
                  <Oshimark icon={asset.icon} symbol={asset.symbol} size={30} />
                  <div>
                    <b>{asset.display_name}</b>
                    <small>{asset.symbol}</small>
                  </div>
                </Link>
              ) : (
                <>
                  <span className={styles.pie} style={{ "--p": `${buyPct}%` } as React.CSSProperties} />
                  <div>
                    <b>All market</b>
                    <small>every listed stock</small>
                  </div>
                </>
              )}
              {asset ? (
                <Link href={`/stocks/${encodeURIComponent(asset.symbol)}`} className={styles.px}>
                  {num(asset.current_mid_price)} <span className={ui[toneClass(asset.move_24h_pct)]}>{signedPct(asset.move_24h_pct)}</span>
                </Link>
              ) : null}
            </div>
            <Seg
              label="Flow window"
              value={mode}
              onChange={setMode}
              options={[
                { value: "current_tick", label: "CURRENT BATCH" },
                { value: "per_minute", label: "PER MINUTE" },
                { value: "cycles_24h", label: "24 HOURS" },
              ]}
            />
          </div>
          <div className={styles.stats}>
            <div>
              <span>BUY SHARES</span>
              <b className={ui.up}>{stats.buyQty.toLocaleString("en-US")}</b>
            </div>
            <div>
              <span>SELL SHARES</span>
              <b className={ui.down}>{stats.sellQty.toLocaleString("en-US")}</b>
            </div>
            <div>
              <span>TOTAL FLOW</span>
              <b>{(stats.buyQty + stats.sellQty).toLocaleString("en-US")}</b>
            </div>
            <div>
              <span>ORDERS</span>
              <b>{stats.n.toLocaleString("en-US")}</b>
            </div>
          </div>
          <div className={styles.charts}>
            <div className={styles.chartBox}>
              <div className={styles.cl}>
                {mode === "current_tick" ? "PENDING FLOW · THIS BATCH" : mode === "per_minute" ? "ORDER FLOW · PER MINUTE, LAST HOUR" : "EXECUTED FLOW · 10-MIN CYCLES, 24H"}
              </div>
              {flowSum ? (
                <div className={styles.flowKey}>
                  <p>
                    <span className={ui.up}>▲ BUY {flowTotals.buy.toLocaleString("en-US")} sh</span>
                    {flowSplit}
                    <span className={ui.down}>SELL {flowTotals.sell.toLocaleString("en-US")} sh ▼</span>
                  </p>
                  <div className={ui.pressure}>
                    <i style={{ width: `${((flowTotals.buy / flowSum) * 100).toFixed(1)}%` }} />
                  </div>
                </div>
              ) : null}
              <div className={styles.chartArea}>
                {points.length && axis ? (
                  <div className={styles.flowPlot}>
                    <FlowBars slots={slots} cursor={mode === "current_tick" && now !== null ? axisCursor(axis, now) : null} />
                    <div className={styles.flowAxis} suppressHydrationWarning>
                      <span>{axisEnds[0]}</span>
                      <span>{axisEnds[1]}</span>
                    </div>
                  </div>
                ) : (
                  <div className={styles.chartEmpty}>{mode === "current_tick" ? "No orders in this batch yet." : "No orders in this window."}</div>
                )}
              </div>
            </div>
            <div className={styles.chartBox}>
              <div className={styles.cl}>{asset ? asset.symbol : "ALL-MARKET"} · HOURLY CANDLES, 24H</div>
              <div className={styles.chartArea}>
                <MiniCandles candles={candles} />
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

// ── The tape, grouped by 10-minute batch ─────────────────────────────────
const TapeRow = memo(function TapeRow({ trade, icon, tag, fresh, wave, accent }: { trade: MarketHubTrade; icon: string | null | undefined; tag: "friend" | "rival" | "me" | null; fresh: boolean; wave: number; accent: string }) {
  const tf = useTimeFormat();
  const buy = isBuy(trade);
  const whale = trade.gross_cash >= WHALE;
  const mega = trade.gross_cash >= MEGA;
  return (
    <div className={[styles.fl, whale ? styles.whale : "", mega ? styles.mega : "", tag === "me" ? styles.me : "", fresh ? styles.fresh : ""].filter(Boolean).join(" ")} style={{ "--c": accent, "--wave": wave } as React.CSSProperties}>
      <time>{tf.clock(trade.ts, { seconds: true, was: "bare", label: false })}</time>
      {trade.username ? (
        <Link href={`/profile/${encodeURIComponent(trade.username)}`} className={styles.p}>
          <Avatar name={trade.username} color={trade.profile_color} />
          <b>{tag === "me" ? "you" : trade.username}</b>
          {tag === "friend" ? <span className={`${styles.tg} ${styles.fr}`}>FRIEND</span> : tag === "rival" ? <span className={`${styles.tg} ${styles.rv}`}>RIVAL</span> : null}
        </Link>
      ) : (
        <span className={`${styles.p} ${styles.anon}`}>
          <Avatar name={null} color={null} />
          <b>anon</b>
        </span>
      )}
      <span className={`${styles.sd} ${buy ? styles.sdB : styles.sdS}`}>{buy ? "BUY" : "SELL"}</span>
      <Link href={`/stocks/${encodeURIComponent(trade.symbol)}`} className={styles.st} data-peek-stock={trade.symbol}>
        <Oshimark icon={icon ?? trade.icon} symbol={trade.symbol} size={18} />
        {trade.symbol}
        {whale ? <span className={styles.wtag}>{mega ? "MEGA" : "WHALE"}</span> : null}
      </Link>
      <span className={`${styles.r} ${styles.q}`}>{trade.quantity.toLocaleString("en-US")}</span>
      <span className={`${styles.r} ${styles.pxc}`}>{num(trade.price)}</span>
      <span className={`${styles.r} ${styles.nt} ${buy ? ui.up : ui.down}`}>
        {buy ? "+" : "−"}${num(trade.gross_cash)}
      </span>
      <span className={styles.mob}>
        <span className={`${styles.sd} ${buy ? styles.sdB : styles.sdS}`}>{buy ? "BUY" : "SELL"}</span>
        <Oshimark icon={icon ?? trade.icon} symbol={trade.symbol} size={16} />
        <b>{trade.symbol}</b> {trade.quantity} @ {num(trade.price)}
        {whale ? <span className={styles.wtag}>{mega ? "MEGA" : "WHALE"}</span> : null}
      </span>
    </div>
  );
});

function useFriendSets(enabled: boolean) {
  const [sets, setSets] = useState<{ friends: Set<string>; rivals: Set<string> } | null>(null);
  useEffect(() => {
    if (!enabled || sets) return;
    let cancelled = false;
    Promise.all(
      (["friends", "rivals"] as const).map((scope) =>
        apiFetch<Record<string, unknown>>(`/api/leaderboard?scope=${scope}&window=all&limit=200`)
          .then((result) => new Set(normalizeLeaderboardResponse(result).entries.filter((entry) => !entry.is_me).map((entry) => entry.username.toLowerCase())))
          .catch(() => new Set<string>()),
      ),
    ).then(([friends, rivals]) => !cancelled && setSets({ friends, rivals }));
    return () => {
      cancelled = true;
    };
  }, [enabled, sets]);
  return sets;
}

function Tape({ initialTicker = "" }: { initialTicker?: string }) {
  const tf = useTimeFormat();
  const liveTrades = useHubStore((state) => state.trades);
  const batchTotals = useHubStore((state) => state.batchTotals);
  const nextCursor = useHubStore((state) => state.nextCursor);
  const isLoadingMore = useHubStore((state) => state.isLoadingMore);
  const loadMoreTrades = useHubStore((state) => state.loadMoreTrades);
  const isLoading = useHubStore((state) => state.isLoading);
  const bySymbol = useAssetMap();
  const { user } = useAuth();
  const { theme } = useTheme();
  const [side, setSide] = useState<Side>("all");
  const [size, setSize] = useState<"0" | "100" | "1000">("0");
  const [who, setWho] = useState<Who>("all");
  const [ticker, setTicker] = useState(initialTicker.toUpperCase().slice(0, 4));
  const [live, setLive] = useState(true);
  const [frozen, setFrozen] = useState<MarketHubTrade[] | null>(null);
  const [limit, setLimit] = useState(PAGE_ROWS);
  const sets = useFriendSets(who === "friends" || who === "rivals");

  const trades = live ? liveTrades : frozen ?? liveTrades;
  const waiting = live || !frozen ? 0 : liveTrades.length - frozen.length;
  const me = user?.username?.toLowerCase() ?? null;

  // Rows that arrived after the first render slide in: whatever wasn't in the trades rendered before.
  const [shownTrades, setShownTrades] = useState(trades);
  const [fresh, setFresh] = useState<Set<number>>(() => new Set());
  if (trades !== shownTrades) {
    const seen = new Set(shownTrades.map((trade) => trade.id));
    setShownTrades(trades);
    setFresh(new Set(trades.filter((trade) => !seen.has(trade.id)).map((trade) => trade.id)));
  }

  const tagOf = (trade: MarketHubTrade): "friend" | "rival" | "me" | null => {
    const name = trade.username?.toLowerCase();
    if (!name) return null;
    if (me && name === me) return "me";
    if (sets?.friends.has(name)) return "friend";
    if (sets?.rivals.has(name)) return "rival";
    return null;
  };

  const match = (trade: MarketHubTrade) => {
    if (side === "buy" && !isBuy(trade)) return false;
    if (side === "sell" && isBuy(trade)) return false;
    if (trade.gross_cash < Number(size)) return false;
    if (ticker && !trade.symbol.toUpperCase().startsWith(ticker)) return false;
    if (who !== "all") {
      const tag = tagOf(trade);
      if (who === "me" ? tag !== "me" : who === "friends" ? tag !== "friend" : tag !== "rival") return false;
    }
    return true;
  };

  const batches = useMemo(() => {
    const groups: Array<{ key: number; all: MarketHubTrade[] }> = [];
    for (const trade of trades) {
      const key = batchKeyOf(trade.ts);
      const last = groups[groups.length - 1];
      if (last && last.key === key) last.all.push(trade);
      else groups.push({ key, all: [trade] });
    }
    return groups;
  }, [trades]);

  let shown = 0;
  let waved = 0;
  const rendered: React.ReactNode[] = [];
  for (const batch of batches) {
    if (shown >= limit) break;
    const hits = batch.all.filter(match);
    if (!hits.length) continue;
    // Past what's loaded, the server's count of the batch (a big landing only carries its newest rows).
    const totals = batchTotals[batch.key];
    const counted = totals && totals.fills > batch.all.length ? totals : null;
    const fillCount = counted ? counted.fills : batch.all.length;
    const vol = counted ? counted.gross : batch.all.reduce((sum, trade) => sum + trade.gross_cash, 0);
    const buyVol = counted ? counted.buy : batch.all.filter(isBuy).reduce((sum, trade) => sum + trade.gross_cash, 0);
    const net = buyVol - (vol - buyVol);
    const landed = batch.all.some((trade) => fresh.has(trade.id));
    rendered.push(
      <div key={batch.key} className={`${styles.bgrp} ${landed ? styles.landed : ""}`}>
        <div className={styles.bgrpHead}>
          <b>{tf.clock(batch.key * BATCH_MS, { was: "bare" })} BATCH</b>
          <span>
            {fillCount.toLocaleString("en-US")} fills{hits.length < fillCount ? ` · ${hits.length} shown` : ""}
          </span>
          <span>{compactMoney(vol)}</span>
          <span className={styles.flow} title="buy vs sell dollars">
            <i style={{ width: `${vol ? ((buyVol / vol) * 100).toFixed(0) : 50}%` }} />
          </span>
          <span className={`${styles.net} ${ui[toneClass(net)]}`}>net {net >= 0 ? `buy +${compactMoney(net)}` : `sell −${compactMoney(Math.abs(net))}`}</span>
        </div>
        {hits.map((trade) => {
          const isFresh = fresh.has(trade.id);
          return <TapeRow key={trade.id} trade={trade} icon={bySymbol.get(trade.symbol.toUpperCase())?.icon} tag={tagOf(trade)} fresh={isFresh} wave={isFresh ? Math.min(waved++, LANDING_WAVE_ROWS) : 0} accent={talentAccent(trade.color, theme)} />;
        })}
      </div>,
    );
    shown += hits.length;
  }

  return (
    <>
      <div className={styles.fbar}>
        <Seg label="Side" value={side} onChange={setSide} options={[{ value: "all", label: "ALL" }, { value: "buy", label: "BUYS", tone: "up" }, { value: "sell", label: "SELLS", tone: "down" }]} />
        <Seg label="Size" value={size} onChange={setSize} options={[{ value: "0", label: "ANY SIZE" }, { value: "100", label: "≥$100" }, { value: "1000", label: "WHALES ≥$1K", tone: "blue" }]} />
        <Seg
          label="Who"
          className={styles.who}
          value={who}
          onChange={setWho}
          options={[{ value: "all", label: "EVERYONE" }, { value: "friends", label: "FRIENDS" }, { value: "rivals", label: "RIVALS" }, ...(user ? [{ value: "me" as const, label: "ME" }] : [])]}
        />
        <label className={styles.find}>
          {ticker && bySymbol.get(ticker) ? <Oshimark icon={bySymbol.get(ticker)?.icon} symbol={ticker} size={15} /> : <span className={ui.label}>$</span>}
          <input value={ticker} maxLength={4} placeholder="TICKER" autoComplete="off" spellCheck={false} aria-label="Filter by ticker" onChange={(event) => setTicker(event.target.value.toUpperCase().replace(/[^A-Z]/g, ""))} />
        </label>
        <button
          type="button"
          className={styles.live}
          aria-pressed={live}
          onClick={() => {
            if (live) setFrozen(liveTrades);
            else setFrozen(null);
            setLive(!live);
          }}
        >
          <i />
          {live ? "LIVE" : `PAUSED${waiting > 0 ? ` · ${waiting} NEW` : ""}`}
        </button>
      </div>
      <div className={`${styles.fl} ${styles.flHead}`} aria-hidden="true">
        <span>Time</span>
        <span>Player</span>
        <span>Side</span>
        <span>Stock</span>
        <span className={styles.r}>Qty</span>
        <span className={styles.r}>Price</span>
        <span className={styles.r}>Gross</span>
      </div>
      <div>{rendered.length ? rendered : <div className={styles.emptyTape}>{isLoading ? "Loading the tape…" : "Nothing matches these filters in the loaded tape."}</div>}</div>
      {shown >= limit || nextCursor ? (
        <button
          type="button"
          className={styles.more}
          disabled={isLoadingMore}
          onClick={() => {
            // A batch shows whole, so more rows than the limit can already be on screen.
            const next = Math.max(limit, shown) + PAGE_ROWS;
            setLimit(next);
            if (trades.filter(match).length < next) void loadMoreTrades();
          }}
        >
          {isLoadingMore ? "LOADING…" : "LOAD EARLIER BATCHES ↓"}
        </button>
      ) : null}
    </>
  );
}

// ── Side panels ──────────────────────────────────────────────────────────
function PendingOrders() {
  const tf = useTimeFormat();
  const { user } = useAuth();
  const orders = useProfileStore((state) => state.pendingLiveOrders);
  const fetchPortfolioOrders = useProfileStore((state) => state.fetchPortfolioOrders);
  const refreshTradingState = useProfileStore((state) => state.refreshTradingState);
  const bySymbol = useAssetMap();
  const [confirm, setConfirm] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (user) void fetchPortfolioOrders();
  }, [fetchPortfolioOrders, user]);

  if (!user) return null;

  const cancel = async (id: number) => {
    setBusy(true);
    setError(null);
    try {
      await apiFetch("/api/market/orders/cancel", { method: "POST", body: JSON.stringify({ order_id: id }) });
      setConfirm(null);
      await refreshTradingState();
    } catch (nextError) {
      setError(String((nextError as Error).message || nextError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Your pending orders</h2>
        <span className={ui.aside}>cancel before the batch</span>
      </div>
      <div className={styles.allowance}>
        <OrderAllowanceMeter compact />
      </div>
      {orders.length ? (
        orders.map((order) => {
          const buy = order.side === "buy";
          return (
            <div key={order.id} className={styles.pord}>
              <Oshimark icon={bySymbol.get(order.symbol.toUpperCase())?.icon} symbol={order.symbol} size={22} />
              <span>
                <b className={buy ? ui.up : ui.down}>
                  {buy ? "BUY" : "SELL"} {order.requested_quantity}
                </b>{" "}
                <b>{order.symbol}</b>
                <small>executes after {order.execute_after ? tf.clock(order.execute_after) : "the next batch"}</small>
              </span>
              <button type="button" className={confirm === order.id ? styles.confirm : undefined} disabled={busy} onClick={() => (confirm === order.id ? void cancel(order.id) : setConfirm(order.id))}>
                {confirm === order.id ? "CONFIRM" : "CANCEL"}
              </button>
            </div>
          );
        })
      ) : (
        <p className={ui.empty}>No pending orders. Anything you place lands in the next batch.</p>
      )}
      {error ? <p className={styles.err}>{error}</p> : null}
    </section>
  );
}

function LiveRead({ trades }: { trades: MarketHubTrade[] }) {
  const hub = useHubStore((state) => state.hub);
  const windows = hub?.activity.windows;
  const top = hub?.activity.most_active_traders_24h?.[0];
  const lines = [
    windows ? (
      <>
        <b>{windows.batch.trade_count} trades</b> printed in the last batch, tracking at <b>{Math.min(100, Math.round(windows.batch.trade_count * 3.2))}</b> pulse intensity.
      </>
    ) : null,
    windows ? (
      <>
        <b>{compactMoney(windows["1h"].volume_cash)}</b> changed hands over the last hour across <b>{windows["1h"].asset_count}</b> stocks.
      </>
    ) : null,
    top ? (
      <>
        <Link href={`/profile/${encodeURIComponent(top.username)}`}>
          <b>{top.username}</b>
        </Link>{" "}
        is driving the board with <b>{top.trade_count} trades</b> over 24 hours.
      </>
    ) : null,
  ].filter(Boolean);
  if (!lines.length && !trades.length) return null;
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Live read</h2>
        <span className={ui.aside}>from the tape</span>
      </div>
      {lines.map((line, index) => (
        <p key={index} className={styles.readl}>
          <span>{line}</span>
        </p>
      ))}
    </section>
  );
}

function HotSymbols({ trades }: { trades: MarketHubTrade[] }) {
  const bySymbol = useAssetMap();
  const hot = useMemo(() => {
    const counts = new Map<string, number>();
    trades.slice(0, 150).forEach((trade) => counts.set(trade.symbol, (counts.get(trade.symbol) ?? 0) + 1));
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);
  }, [trades]);
  if (!hot.length) return null;
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Hot symbols</h2>
        <span className={ui.aside}>most repeated in the tape</span>
      </div>
      <div className={styles.hots}>
        {hot.map(([symbol, count]) => {
          const asset = bySymbol.get(symbol.toUpperCase());
          return (
            <Link key={symbol} href={`/stocks/${encodeURIComponent(symbol)}`} className={styles.hot} data-peek-stock={symbol}>
              <Oshimark icon={asset?.icon} symbol={symbol} size={14} />
              <b>{symbol}</b>
              <i>×{count}</i>
              <span className={ui[toneClass(asset?.move_24h_pct)]}>{signedPct(asset?.move_24h_pct)}</span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

function NetFlow({ trades }: { trades: MarketHubTrade[] }) {
  const bySymbol = useAssetMap();
  const rows = useMemo(() => {
    const flow = new Map<string, number>();
    trades.forEach((trade) => flow.set(trade.symbol, (flow.get(trade.symbol) ?? 0) + (isBuy(trade) ? trade.gross_cash : -trade.gross_cash)));
    const sorted = [...flow.entries()].sort((a, b) => b[1] - a[1]);
    return { top: sorted.filter(([, value]) => value > 0).slice(0, 5), bottom: sorted.filter(([, value]) => value < 0).slice(-5).reverse(), max: Math.max(1, ...sorted.map(([, value]) => Math.abs(value))) };
  }, [trades]);
  if (!rows.top.length && !rows.bottom.length) return null;
  const row = ([symbol, value]: [string, number]) => (
    <Link key={symbol} href={`/stocks/${encodeURIComponent(symbol)}`} className={styles.flowrow} data-peek-stock={symbol}>
      <Oshimark icon={bySymbol.get(symbol.toUpperCase())?.icon} symbol={symbol} size={18} />
      <b>{symbol}</b>
      <DivBar value={value} max={rows.max} />
      <span className={`${styles.r} ${ui[toneClass(value)]}`}>
        {value >= 0 ? "+" : "−"}
        {compactMoney(Math.abs(value))}
      </span>
    </Link>
  );
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Net flow</h2>
        <span className={ui.aside}>$ bought − sold, loaded tape</span>
      </div>
      {rows.top.map(row)}
      {rows.top.length && rows.bottom.length ? <div className={styles.split} /> : null}
      {rows.bottom.map(row)}
    </section>
  );
}

function BiggestFills({ trades }: { trades: MarketHubTrade[] }) {
  const bySymbol = useAssetMap();
  const big = useMemo(() => [...trades].sort((a, b) => b.gross_cash - a.gross_cash).slice(0, 5), [trades]);
  if (!big.length) return null;
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Biggest fills</h2>
        <span className={ui.aside}>loaded tape</span>
      </div>
      {big.map((trade, index) => (
        <div key={trade.id} className={styles.big}>
          <span className={styles.n}>{index + 1}</span>
          <Oshimark icon={bySymbol.get(trade.symbol.toUpperCase())?.icon ?? trade.icon} symbol={trade.symbol} size={20} />
          <span className={styles.d}>
            {trade.username ? <Link href={`/profile/${encodeURIComponent(trade.username)}`}>{trade.username}</Link> : "anon"} {isBuy(trade) ? "bought" : "sold"} {trade.quantity}{" "}
            <Link href={`/stocks/${encodeURIComponent(trade.symbol)}`}>{trade.symbol}</Link>
          </span>
          <span className={`${styles.v} ${isBuy(trade) ? ui.up : ui.down}`}>{compactMoney(trade.gross_cash)}</span>
        </div>
      ))}
    </section>
  );
}

function ActiveTraders() {
  const hub = useHubStore((state) => state.hub);
  const traders = hub?.activity.most_active_traders_24h ?? [];
  const now = useNow();
  if (!traders.length) return null;
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Most active traders</h2>
        <span className={ui.aside}>trades · 24h</span>
      </div>
      {traders.slice(0, 5).map((trader, index) => (
        <div key={trader.user_id} className={styles.big}>
          <span className={styles.n}>{index + 1}</span>
          <Avatar name={trader.username} color={trader.profile_color} />
          <span className={styles.d} suppressHydrationWarning>
            <Link href={`/profile/${encodeURIComponent(trader.username)}`}>{trader.username}</Link> · {trader.distinct_assets} stocks · {compactMoney(trader.volume_cash)}{now === null ? "" : ` · ${timeAgo(trader.latest_trade_at, now)}`}
          </span>
          <span className={styles.v}>{trader.trade_count}</span>
        </div>
      ))}
    </section>
  );
}

function LastTick() {
  const tf = useTimeFormat();
  const adjustments = useHubStore((state) => state.adjustments);
  const bySymbol = useAssetMap();
  const last = adjustments?.last_tick;
  const moves = useMemo(() => {
    if (!adjustments || !last) return [];
    return adjustments.feed.filter((item) => item.interval_key === last.interval_key && (!item.market_date || !last.market_date || item.market_date === last.market_date) && item.move_pct !== null);
  }, [adjustments, last]);
  if (!last || !moves.length) return null;
  const up = [...moves].filter((item) => (item.move_pct ?? 0) > 0).sort((a, b) => (b.move_pct ?? 0) - (a.move_pct ?? 0));
  const down = [...moves].filter((item) => (item.move_pct ?? 0) < 0).sort((a, b) => (a.move_pct ?? 0) - (b.move_pct ?? 0));
  const label = TICKS.find((tick) => tick.key === last.interval_key)?.label ?? last.interval_key;
  const col = (items: typeof moves, tone: "up" | "down") =>
    items.slice(0, 5).map((item) => (
      <Link key={`${item.symbol}-${tone}`} href={`/stocks/${encodeURIComponent(item.symbol)}`} className={styles.adjr} data-peek-stock={item.symbol}>
        <Oshimark icon={bySymbol.get(item.symbol.toUpperCase())?.icon ?? item.icon} symbol={item.symbol} size={17} />
        <span>
          {item.symbol}
          <small>{num(item.price_after)}</small>
          <TickReasons reasons={item.reasons} compact className={styles.adjWhy} />
        </span>
        <b className={ui[tone]}>{signedPct(item.move_pct)}</b>
      </Link>
    ));
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Last tick</h2>
        <span className={ui.aside} suppressHydrationWarning>
          {label.toUpperCase()} · {last.applied_at ? tf.clock(last.applied_at) : ""} · {last.applied_count ?? moves.length} moves
        </span>
      </div>
      <div className={styles.adjf}>
        <div>
          <h4>
            <span className={ui.up}>UPWARD</span>
            <span>{up.length}</span>
          </h4>
          {col(up, "up")}
        </div>
        <div>
          <h4>
            <span className={ui.down}>DOWNWARD</span>
            <span>{down.length}</span>
          </h4>
          {col(down, "down")}
        </div>
      </div>
    </section>
  );
}

// ── 24h boards + heartbeat ───────────────────────────────────────────────
function Boards() {
  const assets = useMarketStore((state) => state.assets);
  const hub = useHubStore((state) => state.hub);
  const volumeWinners = hub?.leaders.volume_winners ?? [];
  const bySymbol = useAssetMap();
  const withMove = assets.filter((asset) => asset.move_24h_pct !== null);
  const board = (title: string, hint: string, rows: React.ReactNode) => (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>{title}</h2>
        <span className={ui.aside}>{hint}</span>
      </div>
      {rows}
    </section>
  );
  return (
    <div className={styles.boards}>
      {board(
        "Fastest movers",
        "biggest 24h gain",
        [...withMove].sort((a, b) => (b.move_24h_pct ?? 0) - (a.move_24h_pct ?? 0)).slice(0, 5).map((asset) => <RankRow key={asset.symbol} symbol={asset.symbol} icon={asset.icon} detail={asset.display_name} tone="up" value={signedPct(asset.move_24h_pct)} />),
      )}
      {board(
        "Pressure board",
        "heaviest 24h pressure",
        [...withMove].sort((a, b) => (a.move_24h_pct ?? 0) - (b.move_24h_pct ?? 0)).slice(0, 5).map((asset) => <RankRow key={asset.symbol} symbol={asset.symbol} icon={asset.icon} detail={asset.display_name} tone="down" value={signedPct(asset.move_24h_pct)} />),
      )}
      {board(
        "Flow leaders",
        "24h share volume",
        [...assets].sort((a, b) => (b.volume_24h ?? 0) - (a.volume_24h ?? 0)).slice(0, 5).map((asset) => <RankRow key={asset.symbol} symbol={asset.symbol} icon={asset.icon} detail={asset.display_name} value={`${(asset.volume_24h ?? 0).toLocaleString("en-US")} sh`} />),
      )}
      {board(
        "Volume momentum",
        "flow acceleration",
        volumeWinners.length ? (
          volumeWinners.slice(0, 5).map((row) => (
            <RankRow
              key={row.symbol}
              symbol={row.symbol}
              icon={bySymbol.get(row.symbol.toUpperCase())?.icon}
              detail={`${row.volume_shares.toLocaleString("en-US")} sh`}
              tone={toneClass(row.volume_change_pct)}
              value={signedPct(row.volume_change_pct)}
            />
          ))
        ) : (
          <p className={ui.empty}>No momentum leaders yet.</p>
        ),
      )}
    </div>
  );
}

const ZONES: Array<[string, string]> = [
  ["NEW YORK", MARKET_TIME_ZONE],
  ["US WEST", "America/Los_Angeles"],
  ["JAPAN", "Asia/Tokyo"],
  ["INDONESIA", "Asia/Jakarta"],
  ["AUSTRIA", "Europe/Vienna"],
  ["AUSTRALIA", "Australia/Sydney"],
  ["UK", "Europe/London"],
];

function zoneParts(now: number, zone: string) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: zone, hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { h: get("hour") % 24, m: get("minute"), s: get("second") };
}

function Clock({ now, zone, label, big }: { now: number; zone: string; label: string; big: boolean }) {
  const { h, m, s } = zoneParts(now, zone);
  const ha = ((h % 12) + m / 60) * 30;
  const ma = (m + s / 60) * 6;
  return (
    <div className={`${styles.clk} ${big ? styles.clkBig : ""}`}>
      <svg viewBox="0 0 40 40" aria-hidden="true">
        <circle cx="20" cy="20" r="18.5" className={styles.face} />
        {[0, 90, 180, 270].map((angle) => (
          <line key={angle} x1="20" y1="3.5" x2="20" y2="6.5" className={styles.mark} transform={`rotate(${angle} 20 20)`} />
        ))}
        {big ? [90, 270].map((angle) => <circle key={angle} cx="20" cy="4.8" r="1.3" className={styles.tickDot} transform={`rotate(${angle} 20 20)`} />) : null}
        <line x1="20" y1="20" x2="20" y2="10" className={styles.hour} transform={`rotate(${ha} 20 20)`} />
        <line x1="20" y1="20" x2="20" y2="6" className={styles.min} transform={`rotate(${ma} 20 20)`} />
        <line x1="20" y1="22" x2="20" y2="5" className={styles.sec} transform={`rotate(${s * 6} 20 20)`} />
        <circle cx="20" cy="20" r="1.4" className={styles.tickDot} />
      </svg>
      <b>
        {String(h).padStart(2, "0")}:{String(m).padStart(2, "0")}
      </b>
      <span>{label}</span>
    </div>
  );
}

function Heartbeat() {
  const tf = useTimeFormat();
  const now = useNow();
  const status = useHubStore((state) => state.hub?.status ?? null);
  const report = useMarketStore((state) => state.report);
  const open = status?.is_trading_open ?? true;
  const settleAt = status?.next_scheduled_settlement_at ? new Date(status.next_scheduled_settlement_at) : null;
  return (
    <div className={styles.heart}>
      <div className={styles.hst} suppressHydrationWarning>
        <div>
          <span>STATUS</span>
          <b className={open ? ui.up : ui.down}>{open ? "OPEN" : status?.trading_status === "manual_closed" ? "PAUSED" : (status?.trading_status ?? "closed").toUpperCase()}</b>
          <em>{status?.trading_message || "Trading session operating normally."}</em>
        </div>
        <div>
          <span>NEXT SETTLEMENT</span>
          <b>{settleAt ? `${tf.format(settleAt, { month: "short", day: "numeric" }).toUpperCase()} · ${tf.clock(settleAt, { alongside: true })}` : "09:00 ET"}</b>
          <em>{settleAt && now ? `in ${formatCountdown(Math.max(0, (settleAt.getTime() - now) / 1000))}` : "daily"}</em>
        </div>
        <div>
          <span>DAILY REPORT</span>
          <Link href="/market/report">
            <b>{report?.market_date?.slice(0, 10) ?? "—"}</b>
          </Link>
          <em>latest settlement summary</em>
        </div>
      </div>
      <div className={styles.clocks} suppressHydrationWarning>
        {now ? ZONES.map(([label, zone], index) => <Clock key={zone} now={now} zone={zone} label={label} big={index === 0} />) : null}
      </div>
    </div>
  );
}

// ── Tab ──────────────────────────────────────────────────────────────────
export function ActivityTab({ initialSymbol = "" }: { initialSymbol?: string }) {
  const trades = useHubStore((state) => state.trades);
  return (
    <>
      <div className={styles.act}>
        <div className={styles.main}>
          <Kpis trades={trades} />
          <Queue />
          <Tape initialTicker={initialSymbol} />
        </div>
        <aside className={styles.side}>
          <PendingOrders />
          <LiveRead trades={trades} />
          <HotSymbols trades={trades} />
          <NetFlow trades={trades} />
          <BiggestFills trades={trades} />
          <ActiveTraders />
          <LastTick />
        </aside>
      </div>
      <Boards />
      <Heartbeat />
      <p className={ui.foot}>
        Orders fill in 10-minute batches. Queued orders show as pressure on each stock until the batch executes them. Every fill nudges the price, and the push stays until the next tick
        pulls the price back toward its target.
      </p>
    </>
  );
}
