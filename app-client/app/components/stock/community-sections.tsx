"use client";

import { EmptyState } from "@/app/components/common/empty-state";
import Link from "next/link";
import { useMemo, useState, type FormEvent } from "react";
import { ArtSlot } from "@/app/components/common/art-slot";
import { Oshimark } from "@/app/components/common/oshimark";
import { userNeedsEmailVerification } from "@/app/components/common/verification-required-notice";
import { useApi, useArticles, useBoardMood, useComments, useOshiboard, useTape, useTreasury } from "@/app/components/stock/use-stock-data";
import { HoverSpark } from "@/app/components/common/hover-spark";
import { apiFetch } from "@/app/lib/api";
import { useFeature } from "@/app/lib/features";
import { supplyNow } from "@/app/lib/supply-hold";
import { useQueuedBuys } from "@/app/lib/queued-buys";
import { useTimeFormat } from "@/app/lib/use-display-time";
import { useNowEvery } from "@/app/lib/use-now";
import { HideComment, hiddenCommentStyle } from "@/app/components/common/hide-comment";
import { normalizeAssetCommentListResponse } from "@/app/lib/normalizers";
import { money, signedPct, timeAgo, toneOf } from "@/app/lib/time";
import { ARTICLE_COMMENT_MOODS, type ArticleCommentMood, type AssetComment, type AssetCommentListResponse, type MarketAsset } from "@/app/lib/types";
import { useAuth } from "@/app/providers/auth-provider";
import { useMarketStore } from "@/app/stores/market-store";
import { MOOD_COLORS } from "@/app/lib/moods";
import styles from "@/app/components/stock/dossier.module.scss";
import { Term } from "@/app/components/common/tip";


const enc = encodeURIComponent;

// ── Holders & supply ─────────────────────────────────────────────────────
export function HoldersSection({ asset }: { asset: MarketAsset }) {
  const board = useOshiboard(asset.symbol);
  const treasury = useTreasury(asset.symbol);
  const mood = useBoardMood(asset.symbol, 0);
  const stats = board.data?.stats;
  const entries = board.data?.entries ?? [];

  const moods = useMemo(() => {
    const counts = new Map<ArticleCommentMood, number>();
    for (const comment of mood.data?.comments ?? []) if (comment.mood) counts.set(comment.mood, (counts.get(comment.mood) ?? 0) + 1);
    const total = [...counts.values()].reduce((sum, value) => sum + value, 0);
    return { total, rows: [...counts.entries()].sort((a, b) => b[1] - a[1]) };
  }, [mood.data]);

  const supply = treasury.data;
  const max = supply?.max_supply ?? (asset.circulating_supply ?? 0) + (asset.treasury_supply ?? 0);
  const circulating = supply?.circulating_supply ?? asset.circulating_supply ?? 0;
  const buffer = asset.broker_buffer ?? max * 0.02;
  // Shares sold since the last tick wait for the next one (the supply hold); the minute clock lets
  // them back on sale here when that tick comes.
  const holdOn = useFeature("supply-hold");
  const tf = useTimeFormat();
  const now = useNowEvery(60_000);
  const live = supplyNow(asset, now);
  const forSale = live.forSale ?? Math.max(0, max - circulating - buffer);
  const soldOut = live.soldOut;
  const backAt = live.backAt !== null ? new Date(live.backAt) : null;
  const buyback = asset.trading_state === "buyback" ? asset.buyback ?? null : null;
  // Buys waiting for the next batch: they take what's for sale first, oldest first.
  const queued = useQueuedBuys(buyback ? null : asset.symbol);
  const queuedShares = queued && !soldOut ? Math.min(queued.shares, forSale) : 0;

  return (
    <section className={styles.sec} id="s-holders">
      <div className={styles.secHead}>
        <h2>Holders &amp; supply</h2>
        <span className={styles.aside}>{stats ? `${stats.member_count.toLocaleString("en-US")} oshis hold ${stats.total_shares.toLocaleString("en-US")} sh` : "oshiboard"}</span>
      </div>
      <div className={styles.holdersGrid}>
        <div>
          <div className={styles.label} style={{ marginBottom: "0.4rem" }}>
            Oshiboard · players who made {asset.symbol} their oshi
          </div>
          {entries.length ? (
            entries.map((entry) => (
              <Link key={entry.user_id} href={`/profile/${enc(entry.username)}`} className={styles.holder}>
                <span className={styles.hRank}>{entry.rank}</span>
                <b>{entry.username}</b>
                <span>{entry.coin_quantity.toLocaleString("en-US")} sh</span>
                <span className={styles.dim}>{money(entry.coin_market_value)}</span>
                <span className={styles.dim}>{stats && stats.total_shares ? `${((entry.coin_quantity / stats.total_shares) * 100).toFixed(1)}%` : ""}</span>
              </Link>
            ))
          ) : (
            board.loading ? <p className={styles.empty}>Loading holders…</p> : <EmptyState symbol={asset.symbol}>Nobody has picked {asset.symbol} as their oshi yet.</EmptyState>
          )}
          <Link href={`/leaderboard?tab=talent&coin=${enc(asset.symbol)}`} className={styles.more}>
            Full oshiboard →
          </Link>
        </div>
        <div>
          <div className={styles.label} style={{ marginBottom: "0.4rem" }}>
            Board mood · last {moods.total || 24} posts
          </div>
          {moods.total ? (
            <>
              <div className={styles.moodBar}>
                {moods.rows.map(([name, count]) => (
                  <i key={name} style={{ flex: count, background: MOOD_COLORS[name] }} title={`${name} ${count}`} />
                ))}
              </div>
              <div className={styles.moodLeg}>
                {moods.rows.slice(0, 5).map(([name, count]) => (
                  <span key={name}>
                    <i style={{ background: MOOD_COLORS[name] }} />
                    {name} {Math.round((count / moods.total) * 100)}%
                  </span>
                ))}
              </div>
            </>
          ) : (
            <p className={styles.empty}>{mood.loading ? "Reading the room…" : "No moods posted yet."}</p>
          )}
          <div className={styles.label} style={{ margin: "1rem 0 0.4rem" }}>
            Supply
          </div>
          <div
            className={styles.supplyBar}
            data-state={buyback ? "buyback" : soldOut ? "soldout" : undefined}
            role="img"
            aria-label={`${Math.round(circulating)} held of ${Math.round(max)} max shares, ${Math.floor(forSale)} for sale${queuedShares >= 1 ? `, ${Math.floor(queued?.shares ?? 0)} queued to buy` : ""}${live.heldBack > 0 ? `, ${Math.floor(live.heldBack)} back at the next tick` : ""}`}
          >
            <i style={{ width: `${max ? Math.min(100, (circulating / max) * 100) : 0}%` }} />
            {live.heldBack > 0 && max ? (
              <b style={{ left: `${Math.min(100, (circulating / max) * 100)}%`, width: `${Math.max(0, Math.min(live.heldBack / max, 1 - circulating / max)) * 100}%` }} />
            ) : null}
            {queuedShares >= 1 && max ? (
              <u style={{ left: `${Math.min(100, ((circulating + live.heldBack) / max) * 100)}%`, width: `${Math.min(queuedShares / max, Math.max(0, 1 - (circulating + live.heldBack) / max)) * 100}%` }} />
            ) : null}
            <s style={{ width: `${max ? Math.min(100, (buffer / max) * 100) : 0}%` }} />
          </div>
          <HeldHistory symbol={asset.symbol} />
          <dl className={styles.kv}>
            <dt>
              <Term k="float">Held by players</Term>
            </dt>
            <dd>{Math.round(circulating).toLocaleString("en-US")}</dd>
            <dt>
              <Term k={soldOut ? "sold-out" : "treasury"}>For sale</Term>
            </dt>
            <dd className={soldOut || buyback ? styles.down : undefined}>{buyback ? "frozen" : soldOut ? "sold out" : Math.floor(forSale).toLocaleString("en-US")}</dd>
            {queued && queued.shares >= 1 && !soldOut ? (
              <>
                <dt>
                  <Term k="queued-buys">Queued to buy</Term>
                </dt>
                <dd className={styles.queued}>
                  {Math.floor(queued.shares).toLocaleString("en-US")}
                  {queued.batchAt !== null && queued.batchAt > now ? ` at ${tf.clock(new Date(queued.batchAt))}` : ""}
                </dd>
              </>
            ) : null}
            {live.heldBack > 0 && backAt ? (
              <>
                <dt>
                  <Term k="held-back">Back at the next tick</Term>
                </dt>
                <dd className={styles.heldBack}>
                  +{Math.floor(live.heldBack).toLocaleString("en-US")} at {tf.clock(backAt)}
                </dd>
              </>
            ) : null}
            <dt>
              <Term k="treasury">Broker&apos;s buffer</Term>
            </dt>
            <dd>{Math.round(buffer).toLocaleString("en-US")}</dd>
            <dt>
              <Term k="max-supply">Max shares</Term>
            </dt>
            <dd>{Math.round(max).toLocaleString("en-US")}</dd>
          </dl>
          {buyback ? (
            <p className={styles.formula}>
              <b>
                <Term k="buyback">Buyback</Term>:
              </b>{" "}
              {Math.round(buyback.shares_over).toLocaleString("en-US")} shares over the max. The broker pays {buyback.price.toFixed(2)} a share ({Math.round(buyback.multiplier * 100)}% of the frozen {buyback.frozen_price.toFixed(2)}), 10 points less each day. What&apos;s still over at the next{" "}
              <Term k="evaluation">weekly evaluation</Term> gets bought back from every holder at the base rate.
            </p>
          ) : live.heldBack > 0 && backAt ? (
            <p className={styles.formula}>
              <b className={styles.heldBack}>
                {Math.floor(live.heldBack).toLocaleString("en-US")} {Math.floor(live.heldBack) === 1 ? "share comes" : "shares come"} back at the next <Term k="tick">tick</Term>
              </b>{" "}
              ({tf.clock(backAt)}). Players sold {Math.floor(live.heldBack) === 1 ? "it" : "them"} since the last tick, and nobody can buy {Math.floor(live.heldBack) === 1 ? "it" : "them"} until then. Max shares reset every Saturday at the <Term k="evaluation">weekly evaluation</Term>, from subscriber count.
            </p>
          ) : holdOn ? (
            <p className={styles.formula}>
              Buying takes shares from the broker; selling gives them back, and they go on sale again at the next <Term k="tick">tick</Term>. Max shares reset every Saturday at the <Term k="evaluation">weekly evaluation</Term>, from subscriber count.
            </p>
          ) : (
            <p className={styles.formula}>
              Buying takes shares from the broker; selling gives them back. Max shares reset every Saturday at the <Term k="evaluation">weekly evaluation</Term>, from subscriber count.
            </p>
          )}
        </div>
      </div>
    </section>
  );
}

type HeldPoint = { date: string; held: number; max_supply: number };

/** Shares held (line) under max shares (dashed) at each morning's settlement, hoverable. Hidden until there's a week of it. */
function HeldHistory({ symbol }: { symbol: string }) {
  const history = useApi<HeldPoint[]>(`/api/market/assets/${enc(symbol)}/held-history?days=90`, (raw) =>
    (Array.isArray(raw.points) ? (raw.points as Array<Record<string, unknown>>) : [])
      .map((row) => ({ date: String(row.date ?? ""), held: Number(row.held), max_supply: Number(row.max_supply) }))
      .filter((row) => row.date && Number.isFinite(row.held) && Number.isFinite(row.max_supply)),
  );
  const [active, setActive] = useState<number | null>(null);
  const rows = useMemo(() => history.data ?? [], [history.data]);
  const points = useMemo(() => rows.map((row) => ({ t: row.date, v: row.held })), [rows]);
  const ceiling = useMemo(() => rows.map((row) => row.max_supply), [rows]);
  if (rows.length < 7) return null;
  const row = rows[active ?? rows.length - 1];
  const first = rows[0];
  const change = row.held - first.held;
  const day = new Date(`${row.date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return (
    <div className={styles.heldHist}>
      <div className={styles.heldHead}>
        <span className={styles.label}>Held · {rows.length}d</span>
        <span className={styles.heldRead}>
          {active === null ? (
            <>
              <b className={styles[toneOf(change)]}>
                {change >= 0 ? "+" : "−"}
                {Math.round(Math.abs(change)).toLocaleString("en-US")}
              </b>{" "}
              since {new Date(`${first.date}T12:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })}
            </>
          ) : (
            <>
              {day}: <b>{Math.round(row.held).toLocaleString("en-US")}</b> of {row.max_supply.toLocaleString("en-US")} ({row.max_supply ? Math.round((row.held / row.max_supply) * 100) : 0}%)
            </>
          )}
        </span>
      </div>
      <HoverSpark points={points} ceiling={ceiling} active={active} onActive={setActive} zeroBase label="Shares held against max shares, daily" color="var(--tal, var(--blue))" height={52} />
    </div>
  );
}

// ── The board ────────────────────────────────────────────────────────────
function commentError(error: unknown) {
  const code = String((error as Error).message || error);
  const known: Record<string, string> = {
    asset_comment_requires_holding: "Hold at least one share to post on the board.",
    invalid_asset_comment: "Posts need some text and a valid mood.",
    unauthenticated: "Sign in to join the board.",
    asset_comment_self_vote: "You can't vote on your own post.",
    invalid_asset_comment_vote: "That vote didn't save.",
  };
  return known[code] ?? code;
}

function Body({ text }: { text: string }) {
  return (
    <p>
      {text.split("\n").map((line, i) => (
        <span key={i} className={line.trimStart().startsWith(">") ? styles.gt : undefined}>
          {line}
          {"\n"}
        </span>
      ))}
    </p>
  );
}

export function BoardSection({ asset }: { asset: MarketAsset }) {
  const { user } = useAuth();
  const [page, setPage] = useState(1);
  const comments = useComments(asset.symbol, page);
  const [override, setOverride] = useState<{ page: number; board: AssetCommentListResponse } | null>(null);
  const [mood, setMood] = useState<ArticleCommentMood | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [voting, setVoting] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const board = override && override.page === page ? override.board : comments.data;
  const verify = userNeedsEmailVerification(user);
  const owned = board?.viewer_context.owned_shares ?? 0;
  const canPost = Boolean(user) && !verify && (board?.viewer_context.can_post ?? owned > 0);
  const total = board?.pagination.total ?? 0;
  const sym = asset.symbol.toUpperCase();

  async function post(event: FormEvent) {
    event.preventDefault();
    if (!text.trim() || !canPost) return;
    setBusy(true);
    setError(null);
    try {
      const raw = await apiFetch<Record<string, unknown>>(`/api/market/assets/${enc(sym)}/comments?page=1&limit=8`, { method: "POST", body: JSON.stringify({ body: text.trim(), mood }) });
      setOverride({ page: 1, board: normalizeAssetCommentListResponse(raw) });
      setPage(1);
      setText("");
      setMood(null);
    } catch (reason) {
      setError(commentError(reason));
    } finally {
      setBusy(false);
    }
  }

  // An admin hid or brought back a post: change it in place (admins still see hidden ones).
  function setHidden(comment: AssetComment, next: Pick<AssetComment, "hidden_at" | "hidden_reason">) {
    if (!board) return;
    setOverride({ page, board: { ...board, comments: board.comments.map((entry) => (entry.id === comment.id ? { ...entry, ...next } : entry)) } });
  }

  async function vote(comment: AssetComment, value: 1 | -1) {
    if (!user) {
      setError("Sign in to vote.");
      return;
    }
    setVoting(comment.id);
    setError(null);
    try {
      const raw = await apiFetch<Record<string, unknown>>(`/api/market/assets/${enc(sym)}/comments/${comment.id}/vote?page=${page}&limit=8`, {
        method: "POST",
        body: JSON.stringify({ value: comment.viewer_vote === value ? 0 : value }),
      });
      setOverride({ page, board: normalizeAssetCommentListResponse(raw) });
    } catch (reason) {
      setError(commentError(reason));
    } finally {
      setVoting(null);
    }
  }

  return (
    <section className={styles.sec} id="s-board">
      <div className={styles.secHead}>
        <h2>The board</h2>
        <span className={styles.aside}>
          {total.toLocaleString("en-US")} post{total === 1 ? "" : "s"} · holders only
        </span>
      </div>
      <form className={styles.composer} onSubmit={(event) => void post(event)}>
        <div className={styles.moods} role="group" aria-label="Mood">
          {ARTICLE_COMMENT_MOODS.map((name) => (
            <button key={name} type="button" className={styles.mood} style={{ "--mc": MOOD_COLORS[name] } as React.CSSProperties} aria-pressed={mood === name} onClick={() => setMood(mood === name ? null : name)} disabled={!canPost}>
              <i />
              {name}
            </button>
          ))}
        </div>
        <div className={styles.composeRow}>
          <textarea rows={2} value={text} onChange={(event) => setText(event.target.value.slice(0, 1000))} placeholder={canPost ? "Say something to the other bagholders" : "Hold a share to post"} disabled={!canPost} aria-label="Post to the board" />
          <button type="submit" className={styles.postBtn} disabled={!canPost || busy || !text.trim()}>
            {busy ? "…" : "POST"}
          </button>
        </div>
        <p className={styles.composeNote}>
          {!user ? (
            <>
              <Link href="/login">Sign in</Link> to vote. Hold shares of {sym} to post.
            </>
          ) : verify ? (
            "Verify your email to post and vote."
          ) : canPost ? (
            `You hold ${owned.toLocaleString("en-US")} ${sym}, so you can post. Pick a mood so everyone knows where you stand.`
          ) : (
            `Only holders can post. Buy a share of ${sym} to join in.`
          )}
        </p>
        {error ? (
          <p className={styles.err} role="alert">
            {error}
          </p>
        ) : null}
      </form>
      {board?.comments.length ? (
        board.comments.map((comment) => (
          <article key={comment.id} className={styles.cmt} style={hiddenCommentStyle(comment)}>
            <div className={styles.votes}>
              <button type="button" aria-pressed={comment.viewer_vote === 1} aria-label="Upvote" onClick={() => void vote(comment, 1)} disabled={voting === comment.id}>
                ▲
              </button>
              <span>{comment.upvotes - comment.downvotes}</span>
              <button type="button" aria-pressed={comment.viewer_vote === -1} aria-label="Downvote" onClick={() => void vote(comment, -1)} disabled={voting === comment.id}>
                ▼
              </button>
            </div>
            <div>
              <div className={styles.cmtMeta}>
                <Link href={`/profile/${enc(comment.author.username)}`}>
                  <b style={comment.author.profile_color ? { color: comment.author.profile_color } : undefined}>{comment.author.username}</b>
                </Link>
                {comment.author_share_quantity > 0 ? (
                  <span className={styles.hold}>
                    {comment.author_share_quantity.toLocaleString("en-US")} {sym}
                  </span>
                ) : null}
                {comment.mood ? (
                  <span className={styles.mb} style={{ "--mc": MOOD_COLORS[comment.mood] } as React.CSSProperties}>
                    {comment.mood}
                  </span>
                ) : null}
                <time suppressHydrationWarning>{timeAgo(comment.created_at)}</time>
                <HideComment kind="stock" comment={comment} onChange={(next) => setHidden(comment, next)} />
              </div>
              <Body text={comment.body} />
            </div>
          </article>
        ))
      ) : (
        comments.loading ? <p className={styles.empty}>Loading the board…</p> : <EmptyState symbol={sym}>Nobody has posted about {sym} yet.</EmptyState>
      )}
      {board && (board.pagination.has_next_page || page > 1) ? (
        <div className={styles.pager}>
          <button type="button" onClick={() => setPage(Math.max(1, page - 1))} disabled={page <= 1}>
            ‹ NEWER
          </button>
          <span>
            {page} / {board.pagination.page_count}
          </span>
          <button type="button" onClick={() => setPage(page + 1)} disabled={!board.pagination.has_next_page}>
            OLDER ›
          </button>
        </div>
      ) : null}
    </section>
  );
}

// ── News, unit mates, tape ───────────────────────────────────────────────
export function NewsSection({ asset }: { asset: MarketAsset }) {
  const articles = useArticles(asset.symbol);
  const tape = useTape(asset.symbol);
  const tf = useTimeFormat();
  const assets = useMarketStore((state) => state.assets);
  const mates = useMemo(() => assets.filter((entry) => entry.unit && entry.unit === asset.unit && entry.symbol !== asset.symbol), [asset.symbol, asset.unit, assets]);
  const items = articles.data ?? [];

  return (
    <section className={styles.sec} id="s-news">
      <div className={styles.secHead}>
        <h2>In the news</h2>
        <span className={styles.aside}>HoloNews + player articles</span>
      </div>
      {items.length ? (
        <div className={styles.newsList}>
          {items.map((article) => (
            <Link key={article.id} href={`/articles/${enc(article.slug)}`} className={styles.nItem}>
              {article.thumbnail_url ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={article.thumbnail_url} alt="" loading="lazy" />
              ) : (
                <ArtSlot kind="chibi" pose="idle" symbol={asset.symbol} icon={asset.icon} width={64} className={styles.nArt} />
              )}
              <span>
                <b>{article.news_item?.headline || article.title}</b>
                <small>
                  <span className={styles.kind}>{article.is_news ? "HOLONEWS" : "ARTICLE"}</span>
                  {article.author && !article.is_news ? ` · ${article.author.username}` : ""} · <span suppressHydrationWarning>{timeAgo(article.published_at ?? article.created_at)}</span>
                  {article.comment_count ? ` · ${article.comment_count} comments` : ""}
                </small>
              </span>
            </Link>
          ))}
        </div>
      ) : (
        articles.loading ? <p className={styles.empty}>Loading coverage…</p> : <EmptyState symbol={asset.symbol}>No coverage of {asset.display_name} yet.</EmptyState>
      )}
      <div className={styles.newsFoot}>
        <Link href={`/articles?stock=${enc(asset.symbol)}`}>All coverage of {asset.symbol} →</Link>
        <Link href="/articles/new">Write about {asset.symbol} →</Link>
      </div>

      {mates.length ? (
        <>
          <div className={styles.label} style={{ margin: "1.2rem 0 0.5rem" }}>
            Also in {asset.unit?.replace(/^hololive\s+/i, "")}
          </div>
          <div className={styles.mates}>
            {mates.map((mate) => (
              <Link key={mate.symbol} href={`/stocks/${enc(mate.symbol)}`} className={styles.mate} data-peek-stock={mate.symbol}>
                <Oshimark icon={mate.icon} symbol={mate.symbol} size={20} />
                <b>{mate.symbol}</b>
                <span className={styles[toneOf(mate.move_24h_pct)]}>{signedPct(mate.move_24h_pct, 1)}</span>
              </Link>
            ))}
          </div>
        </>
      ) : null}

      <div className={styles.label} style={{ margin: "1.2rem 0 0.4rem" }}>
        Tape · recent fills{tf.mode === "market" || tf.mode === "local" ? ` · ${tf.label()}` : ""}
      </div>
      {tape.data?.length ? (
        <div className={styles.tape}>
          {tape.data.map((trade) => (
            <div key={trade.id} className={styles.tapeRow}>
              <time suppressHydrationWarning>{tf.clock(trade.ts, { seconds: true, was: "bare", label: false })}</time>
              <b className={trade.side === "buy" ? styles.up : styles.down}>{trade.side.toUpperCase()}</b>
              <span>{trade.quantity.toLocaleString("en-US")} sh</span>
              <span>@ {trade.price.toFixed(2)}</span>
              <span className={styles.dim}>{money(trade.gross_cash)}</span>
            </div>
          ))}
          <Link href={`/market/activity?symbol=${enc(asset.symbol)}`} className={styles.more}>
            Full tape on Activity →
          </Link>
        </div>
      ) : (
        <p className={styles.empty}>{tape.loading ? "Loading fills…" : `No fills on ${asset.symbol} lately.`}</p>
      )}
    </section>
  );
}
