"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { ArtSlot } from "@/app/components/common/art-slot";
import { BuybackBadge } from "@/app/components/common/buyback-badge";
import { useHasArt } from "@/app/components/common/use-art-image";
import { artId } from "@/app/lib/art-manifest";
import { Oshimark } from "@/app/components/common/oshimark";
import { ComingToMarketNote } from "@/app/components/market/ipo-banner";
import { SiteShell } from "@/app/components/layout/site-shell";
import { BuybackBanner } from "@/app/components/stock/buyback-banner";
import { DividendsSection } from "@/app/components/stock/dividends-section";
import { OshiProtection } from "@/app/components/stock/oshi-protection";
import { ChartSection, DaySection, TicksSection } from "@/app/components/stock/market-sections";
import { ChannelSection, StreamsSection, SuperchatSection } from "@/app/components/stock/channel-sections";
import { BoardSection, HoldersSection, NewsSection } from "@/app/components/stock/community-sections";
import { fmtBig, yen, type Rank } from "@/app/components/stock/format";
import { useChannelStreams, useSuperchats } from "@/app/components/stock/use-stock-data";
import { feePct, feeSharesFor, n2, TradeTicket, useFeeRule } from "@/app/components/trade/trade-ticket";
import { orderTotals } from "@/app/lib/trade-estimate.mjs";
import { activeBuyback, useBuybackSpotlight } from "@/app/lib/buyback";
import { supplyNow } from "@/app/lib/supply-hold";
import { useTimeFormat } from "@/app/lib/use-display-time";
import { useNowEvery } from "@/app/lib/use-now";
import { closeSeries, unitLabel } from "@/app/lib/market-units";
import { talentAccent } from "@/app/lib/talent-color";
import { money, signedPct, toneOf } from "@/app/lib/time";
import type { MarketAsset, PortfolioHolding } from "@/app/lib/types";
import { useAuth } from "@/app/providers/auth-provider";
import { useTheme } from "@/app/providers/theme-provider";
import { useChannelStore } from "@/app/stores/channel-store";
import { useMarketStore } from "@/app/stores/market-store";
import { useProfileStore } from "@/app/stores/profile-store";
import { useOpenStream } from "@/app/stores/stream-store";
import { previewOf } from "@/app/lib/streams";
import { useTradeStore } from "@/app/stores/trade-store";
import { TalentCoin } from "@/app/components/common/talent-coin";
import { heatLabel, useChatterStore } from "@/app/stores/chatter-store";
import styles from "@/app/components/stock/dossier.module.scss";
import { Term } from "@/app/components/common/tip";

const SECTIONS = [
  ["s-chart", "Chart"],
  ["s-day", "Today"],
  ["s-ticks", "Ticks"],
  ["s-divs", "Dividends"],
  ["s-channel", "Channel"],
  ["s-sc", "Superchats"],
  ["s-streams", "Streams"],
  ["s-holders", "Holders"],
  ["s-board", "Board"],
  ["s-news", "News"],
] as const;

function rankOf<T>(items: T[], value: (item: T) => number | null | undefined, target: T | undefined) {
  if (!target) return null;
  const mine = value(target);
  if (mine === null || mine === undefined || !Number.isFinite(mine)) return null;
  return 1 + items.filter((item) => (value(item) ?? -Infinity) > mine).length;
}

/** Which section is on screen, for the sticky section nav. */
function useScrollSpy(ids: readonly string[]) {
  const [active, setActive] = useState<string>(ids[0]);
  useEffect(() => {
    const els = ids.map((id) => document.getElementById(id)).filter((el): el is HTMLElement => el !== null);
    if (!els.length) return;
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((entry) => entry.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
        if (visible[0]) setActive(visible[0].target.id);
      },
      { rootMargin: "-140px 0px -55% 0px" },
    );
    els.forEach((el) => observer.observe(el));
    return () => observer.disconnect();
  }, [ids]);
  return active;
}

/**
 * What selling the whole position right now would bring: the bid (the broker's price in a buyback)
 * less the fee (on every share, or with the market package only on the shares bought in the last
 * day), against what it cost. An estimate: the sell fills in the next batch, big ones slip.
 */
function SellNow({ asset, holding }: { asset: MarketAsset; holding: PortfolioHolding }) {
  const rule = useFeeRule();
  const quantity = holding.quantity;
  const avgCost = holding.avg_cost_basis;
  const price = asset.trading_state === "buyback" && asset.buyback ? asset.buyback.price : asset.current_bid_price ?? asset.current_mid_price;
  if (price === null || price === undefined || !Number.isFinite(price) || quantity <= 0) return null;
  const feeShares = feeSharesFor(rule, quantity, holding);
  const { total: net, fee } = orderTotals({ side: "sell", price, quantity, feeRate: rule.rate, feeShares });
  const result = avgCost !== null && Number.isFinite(avgCost) ? net - avgCost * quantity : null;
  const feeText = !rule.quickSellsOnly
    ? "less the 1% fee"
    : feeShares > 0
      ? `less the ${feePct(rule.rate)} fee on the ${feeShares.toLocaleString("en-US")} share${feeShares === 1 ? "" : "s"} bought in the last ${rule.hours}h`
      : `with no fee (nothing bought in the last ${rule.hours}h)`;
  return (
    <div className={styles.sellNow}>
      <dl className={styles.kv}>
        <dt>If you sold it all now</dt>
        <dd>{money(net)}</dd>
        {result !== null ? (
          <>
            <dt>
              {result >= 0 ? "Profit" : "Loss"}
              {fee > 0 ? " after the fee" : ""}
            </dt>
            <dd className={styles[toneOf(result)]}>
              {result >= 0 ? "+" : "−"}
              {money(Math.abs(result))}
            </dd>
          </>
        ) : null}
      </dl>
      <p>
        At {n2(price)} a share {feeText}. Sells fill in the next batch, and big ones slip a little. <Link href="/how-to-play#when-to-sell">When should I sell?</Link>
      </p>
    </div>
  );
}

export function Dossier({ symbol }: { symbol: string }) {
  const sym = symbol.trim().toUpperCase();
  const assets = useMarketStore((state) => state.assets);
  const loadingAssets = useMarketStore((state) => state.isLoadingOverview);
  const asset = useMemo(() => assets.find((entry) => entry.symbol.toUpperCase() === sym) ?? null, [assets, sym]);

  if (!asset) {
    return (
      <SiteShell>
        <div className={styles.page}>
          <Link href="/stocks" className={styles.back}>
            ← ALL STOCKS
          </Link>
          {loadingAssets ? (
            <p className={styles.missing}>Loading the dossier…</p>
          ) : (
            <ComingToMarketNote symbol={sym} className={styles.missing} fallback={`No stock called ${sym}. It may have been delisted, or the ticker is wrong.`} />
          )}
        </div>
      </SiteShell>
    );
  }
  return <DossierBody key={asset.symbol} asset={asset} />;
}

function DossierBody({ asset }: { asset: MarketAsset }) {
  const { theme } = useTheme();
  const { user } = useAuth();
  const assets = useMarketStore((state) => state.assets);
  const channels = useChannelStore((state) => state.channels);
  const fetchChannels = useChannelStore((state) => state.fetchChannels);
  const portfolio = useProfileStore((state) => state.portfolio);
  const pendingLiveOrders = useProfileStore((state) => state.pendingLiveOrders);
  const openTrade = useTradeStore((state) => state.openTrade);
  const openStream = useOpenStream();
  const [expanded, setExpanded] = useState(false);
  const [coinSpins, setCoinSpins] = useState(0); // tossed each time an order is placed
  const chatterSummary = useChatterStore((state) => state.summary);
  const fetchChatter = useChatterStore((state) => state.fetchChatter);
  const active = useScrollSpy(useMemo(() => SECTIONS.map(([id]) => id), []));
  const spotlight = useBuybackSpotlight();
  const frozen = Boolean(activeBuyback(asset));
  // Sold out or not as of this minute: shares sold since the last tick come back at the next one.
  const supplyLive = supplyNow(asset, useNowEvery(60_000));
  const tf = useTimeFormat();

  useEffect(() => {
    if (!channels.length) void fetchChannels();
  }, [channels.length, fetchChannels]);
  useEffect(() => {
    void fetchChatter();
  }, [fetchChatter]);

  const sym = asset.symbol.toUpperCase();
  const accent = talentAccent(asset.color, theme);
  // The wide banner illustration fills the hero once it exists; until then the key art cutout stands on the right.
  const hasBanner = useHasArt(artId(sym, "banner"));
  const channelId = asset.youtube_channel_id?.trim() || null;
  const streams = useChannelStreams(channelId);
  const superchats = useSuperchats(sym, Boolean(channelId));
  const live = streams.data?.live[0] ?? null;
  const chatter = chatterSummary?.talents.find((talent) => talent.symbol === sym) ?? null;

  const channel = useMemo(() => channels.find((row) => row.channel.symbol?.toUpperCase() === sym || (channelId && row.channel.youtube_channel_id === channelId)) ?? null, [channelId, channels, sym]);
  const listed = useMemo(() => {
    const symbols = new Set(assets.map((entry) => entry.symbol.toUpperCase()));
    return channels.filter((row) => row.channel.symbol && symbols.has(row.channel.symbol.toUpperCase()));
  }, [assets, channels]);

  const holding = useMemo(() => portfolio?.holdings.find((item) => item.symbol.toUpperCase() === sym) ?? null, [portfolio, sym]);
  const pending = useMemo(() => pendingLiveOrders.filter((order) => order.symbol.toUpperCase() === sym), [pendingLiveOrders, sym]);

  const ranks = useMemo<Rank[]>(() => {
    const of = assets.length;
    const scRank = superchats.rank.data;
    return [
      { label: "Subscribers", rank: rankOf(listed, (row) => row.latest?.subscriber_count, channel ?? undefined), of: listed.length || of, value: fmtBig(channel?.latest?.subscriber_count) },
      { label: "Views", rank: rankOf(listed, (row) => row.latest?.view_count, channel ?? undefined), of: listed.length || of, value: fmtBig(channel?.latest?.view_count) },
      { label: "Superchats · 7d", rank: scRank?.rank ?? null, of, value: yen(scRank?.total_in_yen) },
      { label: "Price", rank: rankOf(assets, (entry) => entry.current_mid_price, asset), of, value: n2(asset.current_mid_price) },
      { label: "24h volume", rank: rankOf(assets, (entry) => entry.volume_24h, asset), of, value: `${(asset.volume_24h ?? 0).toLocaleString("en-US")} sh` },
      { label: "Videos", rank: rankOf(listed, (row) => row.latest?.video_count, channel ?? undefined), of: listed.length || of, value: fmtBig(channel?.latest?.video_count) },
    ];
  }, [asset, assets, channel, listed, superchats.rank.data]);

  const move = asset.move_24h_pct;
  const series = closeSeries(asset);
  const d15 = series.length > 1 && asset.current_mid_price ? (asset.current_mid_price - series[0]) / series[0] : null;
  const total = asset.max_supply ?? (asset.circulating_supply ?? 0) + (asset.treasury_supply ?? 0);
  const float = total > 0 ? (asset.circulating_supply ?? 0) / total : null;
  const bio = channel?.channel.youtube_channel_description?.trim() ?? "";
  const bioShort = bio.split(/\n/)[0].slice(0, 160);
  const heroRanks = ranks.filter((rank) => rank.rank !== null && rank.rank <= 20).sort((a, b) => (a.rank ?? 99) - (b.rank ?? 99)).slice(0, 4);

  const openLive = () =>
    live &&
    openStream(previewOf({ ...live, channel_id: live.channel_id ?? channelId }));

  return (
    <SiteShell>
      <div className={styles.page} style={{ "--tal": accent } as React.CSSProperties}>
        <Link href="/stocks" className={styles.back}>
          ← ALL STOCKS
        </Link>

        <header className={styles.hero}>
          <div className={styles.heroInfo}>
            <div className={styles.kicker}>
              <b>{sym}</b>
              <span>{unitLabel(asset.unit)}</span>
              {channelId ? (
                <a href={`https://www.youtube.com/channel/${encodeURIComponent(channelId)}`} target="_blank" rel="noreferrer">
                  YouTube ↗
                </a>
              ) : null}
              {live ? (
                <button type="button" className={styles.livePill} onClick={openLive}>
                  LIVE{live.viewer_count ? ` · ${fmtBig(live.viewer_count)}` : ""}
                </button>
              ) : null}
              {frozen && spotlight ? (
                <a href="#buyback-title" className={styles.supplyBadge}>
                  <BuybackBadge symbol={sym} size="md" />
                </a>
              ) : asset.trading_state === "buyback" ? (
                <a href="#s-holders" className={styles.supplyPill} data-state="buyback">
                  <Term k="buyback">BUYBACK</Term>
                </a>
              ) : supplyLive.soldOut ? (
                <a href="#s-holders" className={styles.supplyPill} data-state="soldout">
                  <Term k="sold-out">SOLD OUT</Term>
                </a>
              ) : null}
              {asset.trading_state !== "buyback" && supplyLive.heldBack >= 1 && supplyLive.backAt !== null ? (
                <a href="#s-holders" className={styles.supplyPill} data-state="held">
                  <Term k="held-back">
                    +{Math.floor(supplyLive.heldBack).toLocaleString("en-US")} AT {tf.clock(new Date(supplyLive.backAt))}
                  </Term>
                </a>
              ) : null}
            </div>
            <h1 className={styles.name}>
              <Oshimark icon={asset.icon} symbol={sym} size={52} />
              <span>{asset.display_name}</span>
            </h1>
            {bioShort ? (
              <p className={styles.bio}>
                {expanded ? bio : bioShort}
                {bio.length > bioShort.length ? (
                  <button type="button" onClick={() => setExpanded(!expanded)}>
                    {expanded ? "less" : "more"}
                  </button>
                ) : null}
              </p>
            ) : null}
            <div className={styles.priceRow}>
              <span className={styles.bigPx}>
                <small>$</small>
                {n2(asset.current_mid_price)}
              </span>
              <span className={`${styles.chg} ${styles[toneOf(move)]}`}>
                {(move ?? 0) > 0 ? "▲" : (move ?? 0) < 0 ? "▼" : "■"} {signedPct(move)}
              </span>
            </div>
            <dl className={styles.quotes}>
              <div>
                <dt>
                  <Term k="spread">Bid / ask</Term>
                </dt>
                <dd>
                  {n2(asset.current_bid_price)} / {n2(asset.current_ask_price)}
                </dd>
              </div>
              <div>
                <dt>
                  <Term k="settlement">09:00 open</Term>
                </dt>
                <dd>{n2(asset.previous_settlement_mid_price)}</dd>
              </div>
              <div>
                <dt>15 days</dt>
                <dd className={styles[toneOf(d15)]}>{signedPct(d15, 1)}</dd>
              </div>
              <div>
                <dt>24h vol</dt>
                <dd>{(asset.volume_24h ?? 0).toLocaleString("en-US")} sh</dd>
              </div>
              <div>
                <dt>
                  <Term k="float">Float</Term>
                </dt>
                <dd>{float !== null ? `${Math.round(float * 100)}%` : "—"}</dd>
              </div>
              <div>
                <dt>Oshi&apos;d by</dt>
                <dd>{asset.oshicoin_users ?? "—"}</dd>
              </div>
              {chatterSummary ? (
                <div title={chatter?.usual_recent !== null && chatter?.usual_recent !== undefined ? `Usually about ${Math.round(chatter.usual_recent)} posts in ${chatterSummary.recent_hours} hours` : undefined}>
                  <dt>{chatterSummary.board} · {chatterSummary.recent_hours}h</dt>
                  <dd>
                    {chatter?.posts_recent ?? 0} posts
                    {chatter && heatLabel(chatter) ? <small className={chatter.heat !== null && chatter.heat >= 1.5 ? styles.up : undefined}> {heatLabel(chatter)}</small> : null}
                  </dd>
                </div>
              ) : null}
            </dl>
            {heroRanks.length ? (
              <div className={styles.ranks}>
                {heroRanks.map((rank) => (
                  <span key={rank.label} className={`${styles.rchip} ${rank.rank === 1 ? styles.top : ""}`}>
                    <b>#{rank.rank}</b> {rank.label.toLowerCase()}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
          {hasBanner ? (
            <ArtSlot slot="banner" symbol={sym} icon={asset.icon} accent={accent} width={1600} priority fit="cover" position="72% 28%" className={styles.heroBanner} />
          ) : (
            <ArtSlot kind="keyart" symbol={sym} icon={asset.icon} accent={accent} width={640} priority className={styles.heroArt} />
          )}
        </header>

        <BuybackBanner asset={asset} held={holding?.quantity ?? 0} eligible={holding?.buyback_offer_shares ?? null} />

        <nav className={styles.snav} aria-label="Sections">
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`} aria-current={active === id}>
              {label}
            </a>
          ))}
        </nav>

        <div className={styles.grid}>
          <div className={styles.main}>
            <ChartSection asset={asset} accent={accent} avgCost={holding && holding.quantity > 0 ? holding.avg_cost_basis : null} />
            <DaySection asset={asset} />
            <TicksSection asset={asset} />
            <DividendsSection asset={asset} />
            <ChannelSection asset={asset} ranks={ranks} streams={streams} />
            <SuperchatSection asset={asset} superchats={superchats} hasChannel={Boolean(channelId)} />
            <StreamsSection asset={asset} channelId={channelId} streams={streams} onOpen={openStream} />
            <HoldersSection asset={asset} />
            <BoardSection asset={asset} />
            <NewsSection asset={asset} />
          </div>

          <aside className={styles.side} aria-label="Order ticket">
            <div className={styles.sideSticky}>
              <div className={styles.ticket} data-keep-clear="column">
                <div className={styles.ticketTop}>
                  <TalentCoin icon={asset.icon} symbol={sym} accent={accent} size={58} spin={coinSpins} />
                  <div>
                    <h2>Trade {sym}</h2>
                    <p>Market order, filled at the next 10-minute batch.</p>
                  </div>
                </div>
                <TradeTicket asset={asset} onPlaced={() => setCoinSpins((count) => count + 1)} />
              </div>
              <div className={`${styles.position} ${user ? "" : styles.anon}`}>
                <h3>Your position</h3>
                {!user ? (
                  <p className={styles.none}>
                    <Link href="/login">Sign in</Link> to trade. New accounts start with $10,000.
                  </p>
                ) : holding && holding.quantity > 0 ? (
                  <>
                    <div className={styles.posBig}>
                      {holding.quantity.toLocaleString("en-US")} {sym}{" "}
                      <small className={styles[toneOf(holding.avg_cost_basis ? (asset.current_mid_price ?? 0) / holding.avg_cost_basis - 1 : null)]}>
                        {signedPct(holding.avg_cost_basis ? (asset.current_mid_price ?? 0) / holding.avg_cost_basis - 1 : null)}
                      </small>
                    </div>
                    <dl className={styles.kv}>
                      <dt>Value</dt>
                      <dd>{money(holding.market_value)}</dd>
                      <dt>Avg cost</dt>
                      <dd>{n2(holding.avg_cost_basis)}</dd>
                      <dt>Unrealized</dt>
                      <dd className={styles[toneOf(holding.unrealized_pnl)]}>
                        {holding.unrealized_pnl >= 0 ? "+" : "−"}
                        {money(Math.abs(holding.unrealized_pnl))}
                      </dd>
                      <dt>Share of your book</dt>
                      <dd>{portfolio && portfolio.total_market_value > 0 ? `${((holding.market_value / portfolio.total_market_value) * 100).toFixed(1)}%` : "—"}</dd>
                    </dl>
                    <SellNow asset={asset} holding={holding} />
                  </>
                ) : (
                  <p className={styles.none}>You don&apos;t hold any {sym}.</p>
                )}
                {user ? <OshiProtection symbol={sym} held={holding?.quantity ?? 0} /> : null}
                {pending.length ? (
                  <div className={styles.pending}>
                    {pending.map((order) => (
                      <div key={order.id}>
                        <span className={order.side === "buy" ? styles.up : styles.down}>
                          {order.side.toUpperCase()} {order.requested_quantity}
                        </span>
                        <span>queued</span>
                      </div>
                    ))}
                    <Link href="/market/activity">Manage pending orders →</Link>
                  </div>
                ) : null}
              </div>
            </div>
          </aside>
        </div>
      </div>

      <div className={styles.mobileBar} role="group" aria-label={`Trade ${sym}`} data-bottom-bar="">
        <span>
          <b>{n2(asset.current_mid_price)}</b>
          <small className={styles[toneOf(move)]}>{signedPct(move)}</small>
        </span>
        <button type="button" className={styles.mBuy} onClick={() => openTrade(sym, "buy")} disabled={frozen && spotlight} title={frozen && spotlight ? "Frozen for a buyback: no buys until it ends" : undefined}>
          {frozen && spotlight ? "FROZEN" : "BUY"}
        </button>
        <button type="button" className={styles.mSell} onClick={() => openTrade(sym, "sell")} disabled={Boolean(user) && !(holding && holding.quantity > 0)}>
          SELL
        </button>
      </div>

    </SiteShell>
  );
}
