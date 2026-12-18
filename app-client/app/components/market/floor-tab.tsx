"use client";

import Link from "next/link";
import { memo, useEffect, useMemo, useState } from "react";
import { FaBan, FaClock, FaSnowflake } from "react-icons/fa6";
import { ArtSlot } from "@/app/components/common/art-slot";
import { BuybackBadge } from "@/app/components/common/buyback-badge";
import { SceneArt } from "@/app/components/common/scene-art";
import { Oshimark } from "@/app/components/common/oshimark";
import { Sparkline } from "@/app/components/common/sparkline";
import { StockChip } from "@/app/components/common/stock-chip";
import { Term } from "@/app/components/common/tip";
import { BuybacksNow } from "@/app/components/market/buybacks-now";
import { compactMoney, num, toneClass, useAssetMap } from "@/app/components/market/bits";
import { formatCountdown, getMarketClock, TICKS } from "@/app/lib/market-clock";
import { useTimeFormat } from "@/app/lib/use-display-time";
import { groupByUnit, unitLabel } from "@/app/lib/market-units";
import { releaseHeldBack } from "@/app/lib/supply-hold";
import { supplyMarkOf } from "@/app/lib/supply-watch.mjs";
import { talentAccent } from "@/app/lib/talent-color";
import { money, signedPct, timeAgo } from "@/app/lib/time";
import type { MarketAsset, MarketHubTrade } from "@/app/lib/types";
import { useNow, useNowEvery } from "@/app/lib/use-now";
import { threadLines, useThreadPosts } from "@/app/lib/use-thread";
import { useAuth } from "@/app/providers/auth-provider";
import { useMotion } from "@/app/providers/motion-provider";
import { useTheme } from "@/app/providers/theme-provider";
import { threadLine, useChatterStore } from "@/app/stores/chatter-store";
import { useHubStore } from "@/app/stores/hub-store";
import { useLeaderboardStore } from "@/app/stores/leaderboard-store";
import { useMarketStore } from "@/app/stores/market-store";
import { useNewsStore } from "@/app/stores/news-store";
import { netWorthCash } from "@/app/lib/economy";
import { useProfileStore } from "@/app/stores/profile-store";
import { StreamsUpNext } from "@/app/components/livestreams/stream-calendar";
import ui from "@/app/components/market/market.module.scss";
import styles from "@/app/components/market/floor-tab.module.scss";

const WHALE_CASH = 1000;
// The chatter index rescans every 5 minutes, and the Floor can stay open all day.
const CHATTER_REFRESH_MS = 5 * 60_000;

function priceSeries(asset: MarketAsset | undefined) {
  return (asset?.sparkline_candles ?? []).map((candle) => candle.close).filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

// ── Left column ──────────────────────────────────────────────────────────
function YourBook() {
  const { user, isLoading } = useAuth();
  const portfolio = useProfileStore((state) => state.portfolio);
  const fetchPortfolio = useProfileStore((state) => state.fetchPortfolio);
  const bySymbol = useAssetMap();

  useEffect(() => {
    if (user) void fetchPortfolio();
  }, [fetchPortfolio, user]);

  const holdings = useMemo(() => {
    return (portfolio?.holdings ?? [])
      .filter((holding) => holding.quantity > 0)
      .map((holding) => {
        const asset = bySymbol.get(holding.symbol.toUpperCase());
        const mid = asset?.current_mid_price ?? holding.current_mid_price ?? 0;
        const open = asset?.previous_settlement_mid_price ?? mid;
        return { holding, asset, mid, value: holding.quantity * mid, day: holding.quantity * (mid - open), pl: holding.avg_cost_basis ? (mid - holding.avg_cost_basis) / holding.avg_cost_basis : null };
      })
      .sort((a, b) => b.value - a.value);
  }, [bySymbol, portfolio]);

  if (!user) {
    return (
      <section className={ui.sec}>
        <div className={ui.secHead}>
          <h2>Your book</h2>
        </div>
        <p className={ui.note}>{isLoading ? "Checking your desk…" : "Sign in to track your bags, net worth and today's P/L here."}</p>
        {!isLoading ? (
          <div className={styles.bookCta}>
            <Link href="/register" className={styles.primary}>Start trading</Link>
            <Link href="/login" className={styles.ghost}>Sign in</Link>
          </div>
        ) : null}
      </section>
    );
  }

  const cash = portfolio ? netWorthCash(portfolio) : 0;
  const equity = cash + holdings.reduce((sum, row) => sum + row.value, 0);
  const day = holdings.reduce((sum, row) => sum + row.day, 0);
  const dayPct = equity - day > 0 ? day / (equity - day) : null;

  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Your book</h2>
        <Link href="/profile" className={ui.aside}>profile →</Link>
      </div>
      <div className={styles.bookTotal}>{portfolio ? money(equity) : "—"}</div>
      <div className={styles.bookSub}>
        <span className={ui[toneClass(day)]}>
          {day >= 0 ? "+" : ""}
          {money(day)} ({signedPct(dayPct)}) today
        </span>
        <span className={ui.flat}>
          cash {money((portfolio?.cash_balance ?? 0) + (portfolio?.held_cash ?? 0))}
          {portfolio?.economy?.net_worth === "cash_and_credit" ? ` · Credit ${money(portfolio.credit_balance)}` : ""}
        </span>
      </div>
      <div className={styles.rows}>
        {holdings.length ? (
          holdings.map(({ holding, asset, mid, pl }) => (
            <Link key={holding.symbol} href={`/stocks/${encodeURIComponent(holding.symbol)}`} className={styles.row} data-peek-stock={holding.symbol} prefetch={false}>
              <span className={styles.sym}>
                <Oshimark icon={asset?.icon} symbol={holding.symbol} size={16} />
                {holding.symbol}
                <BuybackBadge symbol={holding.symbol} size="xs" compact />
              </span>
              <span className={styles.meta}>
                {holding.quantity.toLocaleString("en-US")} sh · avg {num(holding.avg_cost_basis)}
              </span>
              <span className={styles.px}>{num(mid)}</span>
              <span className={`${styles.chg} ${ui[toneClass(pl)]}`}>{signedPct(pl)}</span>
            </Link>
          ))
        ) : (
          <p className={ui.empty}>No bags yet. Pick a talent from the board.</p>
        )}
      </div>
    </section>
  );
}

function Movers({ assets }: { assets: MarketAsset[] }) {
  const movers = useMemo(
    () => [...assets].filter((asset) => asset.move_24h_pct !== null).sort((a, b) => Math.abs(b.move_24h_pct ?? 0) - Math.abs(a.move_24h_pct ?? 0)).slice(0, 8),
    [assets],
  );
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Moving most</h2>
        <span className={ui.aside}>price, 15d</span>
      </div>
      <div className={styles.rows}>
        {movers.map((asset) => {
          const series = priceSeries(asset);
          const tone = toneClass(asset.move_24h_pct);
          return (
            <Link key={asset.symbol} href={`/stocks/${encodeURIComponent(asset.symbol)}`} className={`${styles.row} ${styles.rowSpark}`} data-peek-stock={asset.symbol} prefetch={false}>
              <span className={styles.sym}>
                <Oshimark icon={asset.icon} symbol={asset.symbol} size={16} />
                {asset.symbol}
              </span>
              <Sparkline values={series} tone={tone === "down" ? "down" : "up"} width={100} height={18} className={styles.spark} />
              <span className={styles.px}>{num(asset.current_mid_price)}</span>
              <span className={`${styles.chg} ${ui[tone]}`}>{signedPct(asset.move_24h_pct)}</span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

// ── Center column ────────────────────────────────────────────────────────
function Breaking() {
  const items = useNewsStore((state) => state.items);
  const fetchNews = useNewsStore((state) => state.fetchNews);
  const { calm } = useMotion();
  const [index, setIndex] = useState(0);
  const [swap, setSwap] = useState(0);
  const moving = useMemo(() => items.filter((item) => item.stock_symbols?.length).slice(0, 6), [items]);

  useEffect(() => {
    void fetchNews();
  }, [fetchNews]);

  useEffect(() => {
    if (calm || moving.length < 2) return;
    const timer = window.setInterval(() => {
      setIndex((current) => (current + 1) % moving.length);
      setSwap((current) => current + 1);
    }, 9000);
    return () => window.clearInterval(timer);
  }, [calm, moving.length]);

  if (!moving.length) return null;
  const item = moving[index % moving.length];
  const next = () => {
    setIndex((current) => (current + 1) % moving.length);
    setSwap((current) => current + 1);
  };

  return (
    <div className={styles.breaking}>
      <div className={styles.brkTag}>
        HOLONEWS
        <small>MARKET-MOVING</small>
      </div>
      <div className={styles.brkBody}>
        <button type="button" className={styles.brkNav} onClick={next} aria-label="Next headline">
          {(index % moving.length) + 1}/{moving.length}
        </button>
        <Link key={swap} href={item.article_slug ? `/articles/${encodeURIComponent(item.article_slug)}` : "/articles?type=news"} className={styles.brkHl}>
          {item.headline}
        </Link>
        <div className={styles.impacts}>
          {(item.stock_symbols ?? []).slice(0, 5).map((symbol) => (
            <StockChip key={symbol} symbol={symbol} />
          ))}
        </div>
      </div>
    </div>
  );
}

function Spot({ assets }: { assets: MarketAsset[] }) {
  const { theme } = useTheme();
  const chatter = useChatterStore((state) => state.summary);
  const fetchChatter = useChatterStore((state) => state.fetchChatter);
  useEffect(() => {
    void fetchChatter();
    const timer = window.setInterval(() => void fetchChatter(), CHATTER_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [fetchChatter]);
  const ranked = useMemo(() => [...assets].filter((asset) => asset.move_24h_pct !== null).sort((a, b) => (b.move_24h_pct ?? 0) - (a.move_24h_pct ?? 0)), [assets]);
  if (ranked.length < 2) return null;
  const cards: Array<{ asset: MarketAsset; kind: "up" | "down" }> = [
    { asset: ranked[0], kind: "up" },
    { asset: ranked[ranked.length - 1], kind: "down" },
  ];
  return (
    <div className={styles.spot}>
      {cards.map(({ asset, kind }) => {
        const accent = talentAccent(asset.color, theme);
        return (
          <Link key={kind} href={`/stocks/${encodeURIComponent(asset.symbol)}`} className={styles.spotCard} style={{ "--tal": accent } as React.CSSProperties} prefetch={false}>
            <div className={styles.spotText}>
              <div className={`${styles.spotKicker} ${ui[kind]}`}>{kind === "up" ? "MOONING" : "BLEEDING"}</div>
              <div className={styles.spotSym}>
                <Oshimark icon={asset.icon} symbol={asset.symbol} size={30} />
                {asset.symbol}
              </div>
              <div className={styles.spotName}>
                {asset.display_name} · {unitLabel(asset.unit)}
              </div>
              <div className={`${styles.spotMove} ${ui[kind]}`}>
                {kind === "up" ? "▲" : "▼"} {signedPct(asset.move_24h_pct)} <span className={ui.flat}>{num(asset.current_mid_price)}</span>
              </div>
              <div className={styles.spotLine}>
                {kind === "up" ? "Top gainer since settlement." : "Worst on the board today."} {threadLine(chatter, asset.symbol)}
              </div>
            </div>
            <ArtSlot kind="chibi" pose={kind === "up" ? "hype" : "cope"} symbol={asset.symbol} icon={asset.icon} accent={accent} width={200} className={styles.spotArt} />
          </Link>
        );
      })}
    </div>
  );
}

function tileBg(move: number | null) {
  if (move === null || Math.abs(move) < 0.0005) return "var(--ink-3)";
  const t = Math.max(-1, Math.min(1, move / 0.05));
  const alpha = ((0.1 + Math.abs(t) * 0.62) * 0.55).toFixed(3);
  return t > 0 ? `rgba(46, 227, 142, ${alpha})` : `rgba(255, 68, 96, ${alpha})`;
}

type SupplyMark = NonNullable<ReturnType<typeof supplyMarkOf>>;

/** The corner mark on a tile buys can't have, and its key in the legend. */
function SupplyGlyph({ mark }: { mark: SupplyMark }) {
  const Icon = mark === "buyback" ? FaSnowflake : mark === "restock" ? FaClock : FaBan;
  return (
    <span className={styles.glyph} data-mark={mark} aria-hidden>
      <Icon />
    </span>
  );
}

/** `markText` says the mark for screen readers ("sold out"); the legend explains it to everyone else. */
const Tile = memo(function Tile({ asset, calm, mark, markText }: { asset: MarketAsset; calm: boolean; mark: SupplyMark | null; markText: string | null }) {
  const mid = asset.current_mid_price;
  const [previous, setPrevious] = useState(mid);
  // A fresh object per price change, so a second move the same way restarts the fade timer.
  const [flash, setFlash] = useState<{ dir: "up" | "down" } | null>(null);

  if (mid !== previous) {
    setPrevious(mid);
    if (!calm && previous !== null && mid !== null) setFlash({ dir: mid > previous ? "up" : "down" });
  }

  useEffect(() => {
    if (!flash) return;
    const timer = window.setTimeout(() => setFlash(null), 900);
    return () => window.clearTimeout(timer);
  }, [flash]);

  const move = asset.move_24h_pct;
  return (
    <Link
      href={`/stocks/${encodeURIComponent(asset.symbol)}`}
      className={`${styles.tile} ${flash?.dir === "up" ? styles.flashUp : flash?.dir === "down" ? styles.flashDown : ""}`}
      style={{ "--bg": tileBg(move) } as React.CSSProperties}
      data-mark={mark ?? undefined}
      data-peek-stock={asset.symbol}
      prefetch={false}
      aria-label={`${asset.display_name} ${num(mid)} ${signedPct(move)}${markText ? `, ${markText}` : ""}`}
    >
      <span className={styles.tSym}>
        {asset.symbol}
        <Oshimark icon={asset.icon} symbol={asset.symbol} size={16} />
      </span>
      <span className={styles.tPx}>{num(mid)}</span>
      <span className={`${styles.tChg} ${ui[toneClass(move)]}`}>{signedPct(move)}</span>
      {mark ? <SupplyGlyph mark={mark} /> : null}
    </Link>
  );
});

function Board({ assets }: { assets: MarketAsset[] }) {
  const { calm } = useMotion();
  const tf = useTimeFormat();
  // The minute clock puts held-back shares on sale when their tick comes, as the stock page does.
  const now = useNowEvery(60_000);
  const groups = useMemo(() => groupByUnit(assets), [assets]);
  const marks = useMemo(() => new Map(assets.map((asset) => [asset.symbol, supplyMarkOf(releaseHeldBack(asset, now))])), [assets, now]);
  const marked = [...marks.values()];
  const restock = marked.filter((mark) => mark === "restock").length;
  const soldOut = marked.filter((mark) => mark === "soldOut").length + restock;
  const buybacks = marked.filter((mark) => mark === "buyback").length;
  // Every held share comes back at the same tick, the next one.
  const backAt = restock ? assets.find((asset) => marks.get(asset.symbol) === "restock")?.held_back_until ?? null : null;
  const restockAt = backAt ? `at ${tf.clock(new Date(backAt))}` : "at the next tick";
  const markText: Record<SupplyMark, string> = { soldOut: "sold out", restock: `sold out, restocks ${restockAt}`, buyback: "frozen for a buyback" };
  const up = assets.filter((asset) => (asset.move_24h_pct ?? 0) > 0.00005).length;
  const down = assets.filter((asset) => (asset.move_24h_pct ?? 0) < -0.00005).length;
  return (
    <section className={styles.board}>
      <div className={ui.secHead}>
        <h2>The board</h2>
        <div className={styles.legend}>
          <span>-5%</span>
          <span className={styles.ramp} />
          <span>+5%</span>
          <span>
            {up} up · {down} down · {assets.length} listed
          </span>
        </div>
      </div>
      {soldOut || buybacks ? (
        <div className={styles.marks}>
          {soldOut ? (
            <span>
              <SupplyGlyph mark="soldOut" />
              <Term k="sold-out">{soldOut} sold out</Term>
            </span>
          ) : null}
          {restock ? (
            <span>
              <SupplyGlyph mark="restock" />
              <Term k="held-back">
                {restock} {restock === 1 ? "restocks" : "restock"} {restockAt}
              </Term>
            </span>
          ) : null}
          {buybacks ? (
            <span>
              <SupplyGlyph mark="buyback" />
              <Term k="buyback">{buybacks} in a buyback</Term>
            </span>
          ) : null}
        </div>
      ) : null}
      <div className={styles.groups}>
        {groups.map((group) => {
          const moves = group.assets.map((asset) => asset.move_24h_pct ?? 0);
          const avg = moves.reduce((sum, value) => sum + value, 0) / Math.max(1, moves.length);
          return (
            <div key={group.unit}>
              <div className={styles.grpHead}>
                <Link href={`/market/indexes?index=${encodeURIComponent(group.unit)}`}>{unitLabel(group.unit)}</Link>
                <span className={ui[toneClass(avg)]}>{signedPct(avg)}</span>
              </div>
              <div className={styles.tiles}>
                {group.assets.map((asset) => {
                  const mark = marks.get(asset.symbol) ?? null;
                  return <Tile key={asset.symbol} asset={asset} calm={calm} mark={mark} markText={mark ? markText[mark] : null} />;
                })}
              </div>
            </div>
          );
        })}
      </div>
    </section>
  );
}

// ── Right column ─────────────────────────────────────────────────────────
function Bell() {
  const tf = useTimeFormat();
  const now = useNow();
  const portfolio = useProfileStore((state) => state.portfolio);
  const clock = now ? getMarketClock(now) : null;
  const exposure = portfolio?.total_market_value ?? null;
  const bags = (portfolio?.holdings ?? []).filter((holding) => holding.quantity > 0).length;

  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>The bell</h2>
        <span className={ui.aside}>4 ticks a day</span>
      </div>
      <div className={styles.bellTop} suppressHydrationWarning>
        <div>
          <div className={styles.bellName}>{clock ? clock.nextTick.label.toUpperCase() : "—"}</div>
          <div className={styles.bellCount}>{clock ? formatCountdown(clock.secondsToNextTick) : "--:--:--"}</div>
        </div>
        <SceneArt slot="market-bell" width={92} className={styles.bellArt} />
      </div>
      <p className={styles.bellNote}>
        Every stock reprices on the tick. How hard is secret until it lands.
        {exposure !== null && bags ? (
          <b>
            {" "}
            You carry {money(exposure)} across {bags} stocks into {clock?.nextTick.label ?? "it"}.
          </b>
        ) : null}
      </p>
      <div className={styles.day} suppressHydrationWarning>
        <div className={styles.prog} style={{ width: `calc((100% - 12px) * ${((clock?.dayProgress ?? 0) * 0.75).toFixed(3)})` }} />
        {TICKS.map((tick, index) => {
          const done = clock ? index < clock.ticksLanded && clock.nextTickIndex !== index : false;
          const next = clock?.nextTickIndex === index;
          return (
            <div key={tick.key} className={`${styles.node} ${done ? styles.done : ""} ${next ? styles.next : ""}`}>
              <div className={styles.pip} />
              <b>{tick.label.toUpperCase()}</b>
              <span>{String(tick.hour).padStart(2, "0")}:00</span>
            </div>
          );
        })}
      </div>
      <div className={styles.batch} suppressHydrationWarning>
        <span>
          ORDER BATCH <b>{clock ? tf.clock(clock.nextBatchAt) : "--:--"}</b>
        </span>
        <span className={styles.batchCount}>in {clock ? formatCountdown(clock.secondsToNextBatch, { withHours: false }) : "--:--"}</span>
      </div>
    </section>
  );
}

function WhaleRow({ trade, icon }: { trade: MarketHubTrade; icon: string | null | undefined }) {
  const buy = trade.side.toLowerCase() === "buy";
  const now = useNow();
  return (
    <div className={styles.feedItem}>
      <time suppressHydrationWarning>{now === null ? "" : timeAgo(trade.ts, now)}</time>
      <span>
        {trade.username ? (
          <Link href={`/profile/${encodeURIComponent(trade.username)}`} className={styles.who}>
            {trade.username}
          </Link>
        ) : (
          <span className={styles.who}>anon</span>
        )}{" "}
        <span className={buy ? ui.up : ui.down}>{buy ? "bought" : "sold"}</span>{" "}
        <Link href={`/stocks/${encodeURIComponent(trade.symbol)}`} className={styles.whaleSym} data-peek-stock={trade.symbol}>
          <Oshimark icon={icon ?? trade.icon} symbol={trade.symbol} size={14} /> {trade.quantity.toLocaleString("en-US")} {trade.symbol}
        </Link>{" "}
        <span className={styles.whaleCash}>{compactMoney(trade.gross_cash)}</span>
      </span>
    </div>
  );
}

function WhaleWatch() {
  const trades = useHubStore((state) => state.trades);
  const bySymbol = useAssetMap();
  const whales = useMemo(() => trades.filter((trade) => trade.gross_cash >= WHALE_CASH).slice(0, 5), [trades]);
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Whale watch</h2>
        <Link href="/market/activity" className={ui.aside}>
          all activity →
        </Link>
      </div>
      {whales.length ? (
        whales.map((trade) => <WhaleRow key={trade.id} trade={trade} icon={bySymbol.get(trade.symbol.toUpperCase())?.icon} />)
      ) : (
        <p className={ui.empty}>No fills over $1k in the recent tape.</p>
      )}
    </section>
  );
}

function Thread() {
  const posts = useThreadPosts(4);
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>/vt/ general</h2>
        <Link href="/threads" className={ui.aside}>
          open thread ↗
        </Link>
      </div>
      {posts === null ? (
        <p className={ui.empty}>Loading the thread…</p>
      ) : posts.length ? (
        posts.map((post) => (
          <div key={post.post_id} className={styles.feedItem}>
            <time>No.{post.post_id}</time>
            <p className={styles.post}>
              {threadLines(post.text_content).map((line, index) => (
                <span key={index} className={line.green ? styles.greentext : undefined}>
                  {line.text}
                </span>
              ))}
            </p>
          </div>
        ))
      ) : (
        <p className={ui.empty}>The thread is quiet.</p>
      )}
    </section>
  );
}

function FloorTop() {
  const entries = useLeaderboardStore((state) => state.entries);
  const me = useLeaderboardStore((state) => state.me);
  const fetchLeaderboard = useLeaderboardStore((state) => state.fetchLeaderboard);
  useEffect(() => {
    void fetchLeaderboard({ limit: 5 });
  }, [fetchLeaderboard]);
  const top = entries.slice(0, 4);
  return (
    <section className={ui.sec}>
      <div className={ui.secHead}>
        <h2>Top of the floor</h2>
        <Link href="/leaderboard" className={ui.aside}>
          all →
        </Link>
      </div>
      {top.map((entry, index) => (
        <Link key={entry.user_id} href={`/profile/${encodeURIComponent(entry.username)}`} className={`${styles.lb} ${index === 0 ? styles.first : ""}`}>
          <span className={styles.rk}>{entry.rank}</span>
          <span className={styles.nm}>{entry.username}</span>
          <span className={styles.v}>{compactMoney(entry.total_equity)}</span>
        </Link>
      ))}
      {me && !top.some((entry) => entry.user_id === me.user_id) ? (
        <Link href="/profile" className={`${styles.lb} ${styles.me}`}>
          <span className={styles.rk}>{me.rank}</span>
          <span className={styles.nm}>
            <b>you</b>
          </span>
          <span className={styles.v}>{compactMoney(me.total_equity)}</span>
        </Link>
      ) : null}
      {!top.length ? <p className={ui.empty}>No rankings yet.</p> : null}
    </section>
  );
}

// ── Tab ──────────────────────────────────────────────────────────────────
export function FloorTab() {
  const assets = useMarketStore((state) => state.assets);
  return (
    <div className={styles.floor}>
      <aside className={styles.colL}>
        <YourBook />
        <Movers assets={assets} />
      </aside>
      <div className={styles.colC}>
        <BuybacksNow />
        <Breaking />
        <Spot assets={assets} />
        <Board assets={assets} />
      </div>
      <aside className={styles.colR}>
        <Bell />
        <StreamsUpNext className={ui.sec} headClass={ui.secHead} asideClass={ui.aside} />
        <WhaleWatch />
        <Thread />
        <FloorTop />
      </aside>
    </div>
  );
}
