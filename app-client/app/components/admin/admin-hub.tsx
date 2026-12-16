"use client";

import { schedulerLabel } from "./admin-api";

import Link from "next/link";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  clearAnnouncement,
  closeTrading,
  fetchAdjustmentHealth,
  fetchAdminStats,
  fetchChatReports,
  fetchLiveOrderHealth,
  fetchMarketStatus,
  fetchSchedulerHealth,
  postAnnouncement,
  reopenTrading,
  fetchBugReports,
  setBugReportResolved,
  setSiteMaintenance,
  type AdjustmentHealth,
  type BugReport,
  type AdminOverviewStats,
  type LiveOrderHealth,
  type SchedulerBeat,
  type SchedulerHealth,
} from "@/app/components/admin/admin-api";
import { AdminFrame, AdminGate, AdminLoading, predictionsHref, useAdminAccess, useNow } from "@/app/components/admin/admin-frame";
import { Notice, Section, adminErrorText, adminUi as ui, ago, etTime, fmtCash, fmtCount, until } from "@/app/components/admin/admin-ui";
import { normalizeMarketStatus } from "@/app/lib/normalizers";
import { fetchAdminOverview } from "@/app/lib/predictions/api";
import type { AdminOverview } from "@/app/lib/predictions/types";
import type { MarketStatus } from "@/app/lib/types";
import { useFeature } from "@/app/lib/features";
import { useAuth } from "@/app/providers/auth-provider";
import { useMarketStore } from "@/app/stores/market-store";
import { connectSite, useSiteStore } from "@/app/stores/site-store";
import styles from "@/app/components/admin/admin-hub.module.scss";

// /admin: the back-office landing page. What needs a human first, then whether the machines are
// running, then how busy the site is, then the way into each tool. Polls every 30s.

type Loaded<T> = { data: T | null; error: string | null };
const empty = <T,>(): Loaded<T> => ({ data: null, error: null });

type Attention = { key: string; tone: "warn" | "info"; title: ReactNode; detail?: ReactNode; href?: string; action?: string };

const POLL_MS = 30_000;

function settle<T>(result: PromiseSettledResult<T>, previous: Loaded<T>): Loaded<T> {
  if (result.status === "fulfilled") return { data: result.value, error: null };
  return { data: previous.data, error: adminErrorText(result.reason) };
}

function Row({ label, children, tone }: { label: string; children: ReactNode; tone?: "warn" | "blue" | "dim" }) {
  return (
    <div className={styles.row} data-tone={tone}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

const countOf = (n: number, one: string) => `${fmtCount(n)} ${n === 1 ? one : `${one}s`}`;

const PROBLEM_LABELS: Record<NonNullable<SchedulerBeat["problem"]>, string> = { missing: "Not reporting", gone: "Not reporting", stalled: "Stalled", failing: "Failing" };

/** A heartbeat's pill: the watchdog's verdict when it has one, else the scheduler's own status. */
function beatLabel(beat: SchedulerBeat) {
  return beat.problem ? PROBLEM_LABELS[beat.problem] : schedulerLabel(beat);
}

function buildAttention({
  predictions,
  adjust,
  live,
  beats,
  stats,
  status,
  chatReports,
  now,
}: {
  predictions: AdminOverview | null;
  adjust: AdjustmentHealth | null;
  live: LiveOrderHealth | null;
  beats: SchedulerHealth | null;
  stats: AdminOverviewStats | null;
  status: Partial<MarketStatus> | null;
  chatReports: number | null;
  now: number;
}): Attention[] {
  const items: Attention[] = [];
  const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

  if (chatReports) {
    items.push({
      key: "chat-reports",
      tone: "warn",
      title: `${plural(chatReports, "chat report")} waiting`,
      detail: "Players flagged messages in chat.",
      href: "/admin/moderation",
      action: "Review",
    });
  }

  if (predictions) {
    const disputed = predictions.proposals.filter((market) => market.status === "disputed");
    if (disputed.length) {
      items.push({
        key: "disputed",
        tone: "warn",
        title: `${plural(disputed.length, "disputed call")}`,
        detail: disputed
          .slice(0, 2)
          .map((market) => market.title)
          .join(" · "),
        href: "/predictions/manage#proposals",
        action: "Settle it",
      });
    }
    const ready = predictions.proposals.filter(
      (market) => market.status !== "disputed" && market.proposal && new Date(market.proposal.window_ends_at).getTime() <= now,
    );
    if (ready.length) {
      items.push({ key: "ready", tone: "warn", title: `${plural(ready.length, "call")} past the dispute window`, detail: "Ready to confirm.", href: "/predictions/manage#proposals", action: "Confirm" });
    }
    if (predictions.needs_call.length) {
      const oldest = predictions.needs_call[0];
      items.push({
        key: "needs-call",
        tone: "warn",
        title: `${plural(predictions.needs_call.length, "market")} waiting on a call`,
        detail: oldest ? `Oldest: ${oldest.title}` : undefined,
        href: "/predictions/manage#needs-call",
        action: "Make the call",
      });
    }
    if (predictions.queue.length) {
      items.push({ key: "queue", tone: "info", title: `${plural(predictions.queue.length, "market")} waiting for approval`, href: "/predictions/manage#queue", action: "Review" });
    }
    const halted = predictions.live.filter((market) => market.trading_status === "halted");
    if (halted.length) {
      items.push({ key: "halted", tone: "info", title: `${plural(halted.length, "prediction market")} halted`, detail: halted[0]?.title, href: "/predictions/manage#live", action: "Open" });
    }
  }

  if (adjust) {
    if (adjust.scheduler_status !== "running") {
      items.push({ key: "tick-off", tone: "warn", title: `Tick scheduler: ${schedulerLabel(adjust)}`, detail: "Check the worker heartbeat and overdue ticks.", href: "/admin/market-tuning#ticks", action: "Check" });
    }
    if (adjust.stuck_scheduled_count || adjust.overdue_scheduled_count) {
      items.push({
        key: "tick-stuck",
        tone: "warn",
        title: `${plural(adjust.stuck_scheduled_count || adjust.overdue_scheduled_count, "tick")} stuck`,
        detail: `${adjust.overdue_scheduled_count} more than 10 minutes overdue.`,
        href: "/admin/market-tuning#ticks",
        action: "Force next tick",
      });
    }
    if (adjust.scheduler_enabled && !adjust.open_session_count) {
      items.push({ key: "no-session", tone: "warn", title: "No tick session open for today", detail: "Regenerate the day from market tuning.", href: "/admin/market-tuning#ticks", action: "Fix" });
    }
  }

  if (live) {
    if (live.scheduler_status !== "running") {
      items.push({ key: "live-off", tone: "warn", title: `Live orders: ${schedulerLabel(live)}`, detail: "Check the worker heartbeat and pending orders.", href: "/admin/market-tuning#live-orders", action: "Check" });
    }
    if (live.health.overdue_pending_count) {
      items.push({
        key: "live-overdue",
        tone: "warn",
        title: `${plural(live.health.overdue_pending_count, "queued order")} overdue`,
        detail: live.health.oldest_pending_at ? `Oldest queued ${ago(live.health.oldest_pending_at, now)} ago.` : undefined,
        href: "/admin/market-tuning#live-orders",
        action: "Look",
      });
    }
    const failed = live.recent_batches.find((batch) => batch.error_text || batch.status === "failed");
    if (failed) {
      items.push({ key: "batch-failed", tone: "warn", title: `Batch #${failed.id} ${failed.status || "failed"}`, detail: failed.error_text ?? undefined, href: "/admin/market-tuning#live-orders", action: "Look" });
    }
  }

  if (beats) {
    // Ticks and live orders have rows of their own above.
    const unwell = beats.schedulers.filter((beat) => beat.problem && beat.name !== "adjustment" && beat.name !== "live-orders");
    if (unwell.length) {
      items.push({
        key: "heartbeats",
        tone: "warn",
        title: unwell.length === 1 ? `${unwell[0].label}: ${beatLabel(unwell[0]).toLowerCase()}` : `${plural(unwell.length, "scheduler")} unwell: ${unwell.map((beat) => beat.label).join(", ")}`,
        detail: unwell[0].problem_detail ?? undefined,
        href: "#health",
        action: "See heartbeats",
      });
    }
    if (!beats.alerts_configured) {
      items.push({ key: "alerts-off", tone: "info", title: "Alerts go nowhere", detail: "Set DISCORD_ALERT_WEBHOOK_URL so failures reach Discord." });
    }
  }

  if (status) {
    if (status.last_cycle_error) {
      items.push({ key: "cycle-error", tone: "warn", title: "Last settlement cycle errored", detail: status.last_cycle_error, href: "/admin/market-tuning#ticks", action: "Check" });
    }
    if (status.trading_status === "manual_closed") {
      items.push({ key: "closed", tone: "info", title: "Market is closed by hand", detail: status.trading_message ?? undefined });
    }
  }

  if (stats) {
    const stuckGames = stats.stuck.game_sessions + stats.stuck.pvp_matches + stats.stuck.blackjack_rounds;
    if (stuckGames) {
      const parts = [
        stats.stuck.game_sessions ? plural(stats.stuck.game_sessions, "solo session") : null,
        stats.stuck.pvp_matches ? plural(stats.stuck.pvp_matches, "table match", "table matches") : null,
        stats.stuck.blackjack_rounds ? plural(stats.stuck.blackjack_rounds, "blackjack round") : null,
      ].filter(Boolean);
      items.push({ key: "games-stale", tone: "info", title: `${plural(stuckGames, "game")} left hanging`, detail: `${parts.join(", ")} open for over an hour. Usually abandoned; worth a look if it grows.` });
    }
  }

  return items.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "warn" ? -1 : 1));
}

/** Pause / reopen trading. Players see the message; queued orders wait and fill after reopening. */
function TradingControl({ status, onChanged }: { status: MarketStatus | null; onChanged: () => void }) {
  const [composing, setComposing] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!status) return null;
  const paused = status.trading_status === "manual_closed";
  const settling = status.trading_status === "settling";

  const run = async (action: () => Promise<{ status: Partial<MarketStatus> }>) => {
    setBusy(true);
    setError(null);
    try {
      const result = await action();
      // The header and trade tickets update from the socket too; this covers a dropped socket.
      if (result?.status) useMarketStore.setState({ marketStatus: normalizeMarketStatus(result.status as Record<string, unknown>) });
      setComposing(false);
      setMessage("");
      onChanged();
    } catch (caught) {
      setError(adminErrorText(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.tradingControl}>
      {paused ? (
        <>
          <p className={styles.tradingNote}>Paused by hand. Queued orders are waiting; settlement catches up after you reopen.</p>
          <button type="button" className={ui.btnPrimary} disabled={busy} onClick={() => void run(reopenTrading)}>
            {busy ? "Reopening…" : "Reopen trading"}
          </button>
        </>
      ) : composing ? (
        <form
          className={styles.tradingForm}
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => closeTrading(message));
          }}
        >
          <label className={ui.field}>
            <span>Message for players</span>
            <input
              className={ui.input}
              value={message}
              maxLength={280}
              placeholder="Trading is paused for maintenance. Back soon."
              onChange={(event) => setMessage(event.target.value)}
              autoFocus
            />
          </label>
          <div className={styles.tradingButtons}>
            <button type="submit" className={ui.btnDangerSolid} disabled={busy}>
              {busy ? "Pausing…" : "Pause trading"}
            </button>
            <button type="button" className={ui.btnGhost} disabled={busy} onClick={() => setComposing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className={ui.btnDanger} disabled={settling} onClick={() => setComposing(true)} title={settling ? "Wait for the settlement to finish" : undefined}>
          Pause trading…
        </button>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </div>
  );
}

/**
 * Maintenance by hand: pauses new games site-wide, with a message players see on every page (games
 * in play finish). Releases do the same on their own while they go out, and reopen when live.
 */
function MaintenanceControl() {
  const site = useSiteStore((state) => state.site);
  const refreshSite = useSiteStore((state) => state.refresh);
  const [composing, setComposing] = useState(false);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    connectSite();
  }, []);
  const state = site?.maintenance.state ?? "off";

  const run = async (on: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await setSiteMaintenance(on, message);
      // Every page hears it on the socket; this covers a dropped one here.
      await refreshSite();
      setComposing(false);
      setMessage("");
    } catch (caught) {
      setError(adminErrorText(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={styles.tradingControl}>
      {state !== "off" ? (
        <>
          <p className={styles.tradingNote}>
            {state === "draining"
              ? "A release is going out: new games wait while the ones in play finish. Games reopen by themselves once it's live."
              : `Games paused by hand${site?.maintenance.message ? `: "${site.maintenance.message}"` : ""}. Games in play finish; new ones wait.`}
          </p>
          <button type="button" className={ui.btnPrimary} disabled={busy} onClick={() => void run(false)}>
            {busy ? "Reopening…" : state === "draining" ? "Reopen games now" : "End maintenance"}
          </button>
        </>
      ) : composing ? (
        <form
          className={styles.tradingForm}
          onSubmit={(event) => {
            event.preventDefault();
            void run(true);
          }}
        >
          <label className={ui.field}>
            <span>Message for players</span>
            <input
              className={ui.input}
              value={message}
              maxLength={280}
              placeholder="Games are paused for maintenance. Back soon."
              onChange={(event) => setMessage(event.target.value)}
              autoFocus
            />
          </label>
          <div className={styles.tradingButtons}>
            <button type="submit" className={ui.btnDangerSolid} disabled={busy}>
              {busy ? "Pausing…" : "Pause games"}
            </button>
            <button type="button" className={ui.btnGhost} disabled={busy} onClick={() => setComposing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button type="button" className={ui.btnDanger} onClick={() => setComposing(true)}>
          Games maintenance…
        </button>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </div>
  );
}

const ANNOUNCEMENT_ENDS = [
  { hours: null, label: "Until cleared" },
  { hours: 1, label: "1 hour" },
  { hours: 6, label: "6 hours" },
  { hours: 24, label: "24 hours" },
  { hours: 72, label: "3 days" },
  { hours: 168, label: "7 days" },
] as const;

/**
 * The announcement banner every page shows under the header (info or warning, an optional link,
 * an optional end). Players can dismiss each one; a new post shows again for everyone.
 */
function AnnouncementControl() {
  const site = useSiteStore((state) => state.site);
  const refreshSite = useSiteStore((state) => state.refresh);
  const [composing, setComposing] = useState(false);
  const [text, setText] = useState("");
  const [tone, setTone] = useState<"info" | "warning">("info");
  const [link, setLink] = useState("");
  const [hours, setHours] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    connectSite();
  }, []);
  const current = site?.announcement ?? null;

  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      // Every page hears it on the socket; this covers a dropped one here.
      await refreshSite();
      setComposing(false);
    } catch (caught) {
      setError(adminErrorText(caught));
    } finally {
      setBusy(false);
    }
  };

  const startComposing = () => {
    setText(current?.text ?? "");
    setTone(current?.tone ?? "info");
    setLink(current?.link ?? "");
    setHours(null);
    setComposing(true);
  };

  return (
    <div className={styles.tradingControl}>
      {composing ? (
        <form
          className={styles.tradingForm}
          onSubmit={(event) => {
            event.preventDefault();
            void run(() => postAnnouncement({ text: text.trim(), tone, link: link.trim() || undefined, expires_in_hours: hours }));
          }}
        >
          <label className={ui.field}>
            <span>Announcement</span>
            <input className={ui.input} value={text} maxLength={280} required placeholder="Trading opens to everyone on Friday." onChange={(event) => setText(event.target.value)} autoFocus />
          </label>
          <div className={styles.announceRow}>
            <label className={ui.field}>
              <span>Tone</span>
              <select className={ui.select} value={tone} onChange={(event) => setTone(event.target.value === "warning" ? "warning" : "info")}>
                <option value="info">Info (blue)</option>
                <option value="warning">Warning (amber)</option>
              </select>
            </label>
            <label className={ui.field}>
              <span>Ends</span>
              <select className={ui.select} value={hours ?? ""} onChange={(event) => setHours(event.target.value ? Number(event.target.value) : null)}>
                {ANNOUNCEMENT_ENDS.map((entry) => (
                  <option key={entry.label} value={entry.hours ?? ""}>
                    {entry.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          <label className={ui.field}>
            <span>Link (optional)</span>
            <input className={ui.input} value={link} maxLength={300} placeholder="/changelog or https://…" onChange={(event) => setLink(event.target.value)} />
          </label>
          <div className={styles.tradingButtons}>
            <button type="submit" className={ui.btnPrimary} disabled={busy || !text.trim()}>
              {busy ? "Posting…" : current ? "Replace announcement" : "Post announcement"}
            </button>
            <button type="button" className={ui.btnGhost} disabled={busy} onClick={() => setComposing(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : current ? (
        <>
          <p className={styles.tradingNote}>
            {current.tone === "warning" ? "Warning" : "Announcement"} up on every page: &ldquo;{current.text}&rdquo;
            {current.expires_at ? ` Ends ${etTime(current.expires_at)}.` : " Until cleared."}
          </p>
          <div className={styles.tradingButtons}>
            <button type="button" className={ui.btn} disabled={busy} onClick={startComposing}>
              Edit…
            </button>
            <button type="button" className={ui.btnDanger} disabled={busy} onClick={() => void run(clearAnnouncement)}>
              {busy ? "Clearing…" : "Clear announcement"}
            </button>
          </div>
        </>
      ) : (
        <button type="button" className={ui.btn} onClick={startComposing}>
          Post an announcement…
        </button>
      )}
      {error ? <Notice tone="error">{error}</Notice> : null}
    </div>
  );
}

/** Reports from the "Report a bug" button, newest first (they also go to Discord when its webhook is set). */
function BugReports({ now }: { now: number }) {
  const [status, setStatus] = useState<"open" | "resolved">("open");
  const [data, setData] = useState<{ reports: BugReport[]; open_count: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchBugReports(status));
      setError(null);
    } catch (caught) {
      setError(adminErrorText(caught));
    }
  }, [status]);

  useEffect(() => {
    const first = setTimeout(() => void load(), 0);
    return () => clearTimeout(first);
  }, [load]);

  const toggle = async (report: BugReport) => {
    setBusyId(report.id);
    try {
      await setBugReportResolved(report.id, report.status === "open");
      await load();
    } catch (caught) {
      setError(adminErrorText(caught));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Section
      id="bugs"
      title="Bug reports"
      count={data ? data.open_count : "…"}
      tone={data?.open_count ? "warn" : undefined}
      actions={
        <span className={styles.bugTabs}>
          {(["open", "resolved"] as const).map((key) => (
            <button key={key} type="button" className={ui.btn} aria-pressed={status === key} onClick={() => setStatus(key)}>
              {key === "open" ? "Open" : "Resolved"}
            </button>
          ))}
        </span>
      }
    >
      {error ? <Notice tone="error">{error}</Notice> : null}
      {!data ? (
        <p className={ui.empty}>Loading…</p>
      ) : data.reports.length ? (
        <ul className={styles.bugList}>
          {data.reports.map((report) => (
            <li key={report.id}>
              <div className={styles.bugMeta}>
                <b>#{report.id}</b>
                {report.username ? <Link href={`/profile/${encodeURIComponent(report.username)}`}>{report.username}</Link> : <span>signed out</span>}
                {report.page_path ? <Link href={report.page_path}>{report.page_path}</Link> : null}
                <span title={new Date(report.created_at).toLocaleString()}>{ago(Date.parse(report.created_at), now)} ago</span>
              </div>
              <p className={styles.bugMessage}>{report.message}</p>
              {report.user_agent ? <small className={styles.muted}>{report.user_agent}</small> : null}
              <button type="button" className={report.status === "open" ? ui.btnPrimary : ui.btn} disabled={busyId === report.id} onClick={() => void toggle(report)}>
                {report.status === "open" ? "Resolve" : "Reopen"}
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className={ui.empty}>{status === "open" ? "No open reports." : "Nothing resolved yet."}</p>
      )}
    </Section>
  );
}

export function AdminHub() {
  const access = useAdminAccess();
  const { user } = useAuth();
  const mahjongOn = useFeature("mahjong");
  const altWatch = useFeature("alt-watch");
  const now = useNow(1000);
  const [stats, setStats] = useState<Loaded<AdminOverviewStats>>(empty);
  const [status, setStatus] = useState<Loaded<Partial<MarketStatus>>>(empty);
  const [adjust, setAdjust] = useState<Loaded<AdjustmentHealth>>(empty);
  const [live, setLive] = useState<Loaded<LiveOrderHealth>>(empty);
  const [beats, setBeats] = useState<Loaded<SchedulerHealth>>(empty);
  const [predictions, setPredictions] = useState<Loaded<AdminOverview>>(empty);
  const [chatReports, setChatReports] = useState<number | null>(null);
  const [loadedAt, setLoadedAt] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);

  const { isAdmin, canPredictions, isStaff, initialized } = access;

  const load = useCallback(async () => {
    setBusy(true);
    const [s, st, a, l, p, b, r] = await Promise.allSettled([
      isAdmin ? fetchAdminStats() : Promise.reject(new Error("skip")),
      fetchMarketStatus(),
      isAdmin ? fetchAdjustmentHealth() : Promise.reject(new Error("skip")),
      isAdmin ? fetchLiveOrderHealth(5) : Promise.reject(new Error("skip")),
      canPredictions ? fetchAdminOverview() : Promise.reject(new Error("skip")),
      isAdmin ? fetchSchedulerHealth() : Promise.reject(new Error("skip")),
      isAdmin ? fetchChatReports("open") : Promise.reject(new Error("skip")),
    ]);
    if (isAdmin) {
      setStats((prev) => settle(s, prev));
      setAdjust((prev) => settle(a, prev));
      setLive((prev) => settle(l, prev));
      setBeats((prev) => settle(b, prev));
      if (r.status === "fulfilled") setChatReports(r.value.open_count);
    }
    setStatus((prev) => settle(st, prev));
    if (canPredictions) setPredictions((prev) => settle(p, prev));
    setLoadedAt(Date.now());
    setBusy(false);
  }, [isAdmin, canPredictions]);

  useEffect(() => {
    if (!initialized || !isStaff) return;
    const first = setTimeout(() => void load(), 0);
    const timer = setInterval(() => void load(), POLL_MS);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [initialized, isStaff, load]);

  if (!initialized) return <AdminLoading title="Back office" />;
  if (!isStaff) return <AdminGate title="Back office" signedIn={access.signedIn} need="the mods and admins" />;

  const p = predictions.data;
  const s = stats.data;
  const a = adjust.data;
  const l = live.data;
  const m = status.data;
  const hb = beats.data;
  const attention = buildAttention({ predictions: p, adjust: a, live: l, beats: hb, stats: s, status: m, chatReports, now });
  const warnCount = attention.filter((item) => item.tone === "warn").length;
  const firstLoad = loadedAt === null;
  const disputed = p ? p.proposals.filter((market) => market.status === "disputed").length : 0;
  const open = m ? Boolean(m.is_trading_open) : null;

  const errors = [stats.error, adjust.error, live.error, beats.error, predictions.error].filter(Boolean) as string[];
  const predsLink = predictionsHref(access, user as Record<string, unknown> | null);

  const tools = [
    { href: "/admin/market-tuning", label: "Market tuning", line: "Tick schedule, force a tick, per-stock guardrails, reset.", show: isAdmin },
    { href: "/admin/market-sim", label: "Market simulator", line: "Try spreads, fees, growth and dividends on real data before changing anything. A sandbox.", show: isAdmin },
    { href: "/admin/assets", label: "Assets & prizes", line: "Emojis, profile pictures and the capsule prize pool.", show: access.canAssets },
    { href: predsLink, label: "Predictions control room", line: "Auto pool templates, and whatever's left of the old market-maker markets.", show: canPredictions },
    { href: "/predictions/bookie", label: "Bookie desk", line: "Open a prediction pool and call its winner.", show: isAdmin || Boolean((user as Record<string, unknown> | null)?.is_bookie) },
    { href: "/admin/users", label: "Users", line: "Every account: search, sort, verify, rename, suspend, and what admins have done to each.", show: isAdmin },
    { href: "/admin/people", label: "People & roles", line: "Find a player, hand out or take back roles, suspend or reset a profile.", show: isAdmin },
    { href: "/admin/moderation", label: "Moderation", line: "Chat reports, mutes and bans, and the log of admin actions.", show: isAdmin },
    { href: "/admin/mahjong-feedback", label: "Mahjong feedback", line: "Notes players send from the mahjong beta, newest first.", show: isAdmin && mahjongOn },
    { href: "/admin/announcements", label: "Announcements", line: "Popups visitors see once: write, schedule and retire them.", show: isAdmin },
    { href: "/admin/exchange", label: "Exchange review", line: "Lopsided card sales and trades involving new accounts.", show: isAdmin },
    { href: "/admin/alt-watch", label: "Alt watch", line: "Accounts that look like one player, ranked by value moved between them.", show: isAdmin && altWatch },
    { href: "/admin/enforcement", label: "Enforcement", line: "A list of alts or a buying group: what they hold and what ties them, then ban them all and take their shares back.", show: isAdmin && altWatch },
    { href: "/admin/analytics", label: "Analytics", line: "Sign-ups, active players, retention, referrals and visitors from our own data, plus Umami for both sites.", show: isAdmin },
  ].filter((tool) => tool.show);

  return (
    <AdminFrame
      title="Back office"
      live
      blurb={
        firstLoad ? (
          "Checking the machines…"
        ) : (
          <>
            {open === null ? null : open ? <>Market&apos;s <b>open</b>. </> : <>Market&apos;s <em>closed</em>. </>}
            {warnCount ? (
              <>
                <b>{warnCount}</b> thing{warnCount === 1 ? "" : "s"} need{warnCount === 1 ? "s" : ""} you.
              </>
            ) : (
              "Nothing's on fire."
            )}
          </>
        )
      }
      aside={
        <>
          {loadedAt ? <span className={styles.synced}>synced {ago(loadedAt, now)} ago</span> : null}
          <button type="button" className={ui.btn} onClick={() => void load()} disabled={busy}>
            {busy ? "Syncing…" : "Refresh"}
          </button>
        </>
      }
    >
      {errors.length ? <Notice tone="error">Some panels didn&apos;t load: {Array.from(new Set(errors)).join(" · ")}</Notice> : null}

      <div className={styles.layout}>
        <div className={styles.main}>
          <Section id="attention" title="Needs attention" count={firstLoad ? "…" : attention.length} tone={warnCount ? "warn" : undefined}>
            {firstLoad ? (
              <p className={ui.empty}>Checking…</p>
            ) : attention.length ? (
              <ul className={styles.attention}>
                {attention.map((item) => (
                  <li key={item.key} data-tone={item.tone}>
                    <i aria-hidden="true" />
                    <div className={styles.attText}>
                      <b>{item.title}</b>
                      {item.detail ? <span>{item.detail}</span> : null}
                    </div>
                    {item.href ? (
                      <Link href={item.href} className={item.tone === "warn" ? ui.btnPrimary : ui.btn}>
                        {item.action ?? "Open"} →
                      </Link>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : (
              <p className={styles.allQuiet}>
                <b>All quiet.</b> No disputes, no stuck ticks, nothing waiting on you.
              </p>
            )}
          </Section>

          {isAdmin ? <BugReports now={now} /> : null}

          <Section id="health" title="Health">
            <div className={styles.health}>
              <div className={styles.healthCol}>
                <h3>Market</h3>
                <p className={styles.bigState} data-open={open === null ? undefined : String(open)}>
                  {open === null ? "…" : open ? "Open" : m?.trading_status === "settling" ? "Settling" : m?.trading_status === "manual_closed" ? "Paused" : "Closed"}
                </p>
                <dl className={styles.rows}>
                  {isAdmin ? (
                    <Row label="Next tick" tone="blue">
                      {a?.next_scheduled_at ? (
                        <>
                          {etTime(a.next_scheduled_at, false)} <small>{until(a.next_scheduled_at, now)}</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </Row>
                  ) : null}
                  <Row label="Settlement">
                    {m?.next_scheduled_settlement_at ? (
                      <>
                        {etTime(m.next_scheduled_settlement_at)} <small>{until(m.next_scheduled_settlement_at, now)}</small>
                      </>
                    ) : (
                      "—"
                    )}
                  </Row>
                  {isAdmin ? (
                    <Row label="Live batch">
                      {l?.health.next_execute_after ? (
                        <>
                          {etTime(l.health.next_execute_after, false)} <small>{until(l.health.next_execute_after, now)}</small>
                        </>
                      ) : (
                        <span className={styles.muted}>nothing queued</span>
                      )}
                    </Row>
                  ) : null}
                  {m?.trading_message ? <Row label="Message">{m.trading_message}</Row> : null}
                </dl>
                {isAdmin ? <TradingControl status={(m as MarketStatus | null) ?? null} onChanged={() => void load()} /> : null}
                {isAdmin ? <MaintenanceControl /> : null}
                {isAdmin ? <AnnouncementControl /> : null}
              </div>

              {isAdmin ? (
                <div className={styles.healthCol}>
                  <h3>Schedulers</h3>
                  <dl className={styles.rows}>
                    <Row label="Ticks" tone={a && a.scheduler_status !== "running" ? "warn" : undefined}>
                      {a ? (
                        <>
                          <span className={ui.pill} data-tone={a.scheduler_status === "running" ? "blue" : "warn"}>
                            <i aria-hidden="true" />
                            {schedulerLabel(a)}
                          </span>
                          <small>every {Math.round(a.scheduler_interval_ms / 1000)}s{a.scheduler_lock_held ? " · lock held" : ""}</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </Row>
                    <Row label="Ticks 24h">
                      {a ? (
                        <>
                          {fmtCount(a.applied_24h_count)} applied <small>{fmtCount(a.skipped_24h_count)} skipped</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </Row>
                    <Row label="Stuck" tone={a && (a.stuck_scheduled_count || a.overdue_scheduled_count) ? "warn" : undefined}>
                      {a ? (
                        <>
                          {fmtCount(a.stuck_scheduled_count)} <small>{fmtCount(a.overdue_scheduled_count)} overdue</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </Row>
                    <Row label="Live orders" tone={l && l.scheduler_status !== "running" ? "warn" : undefined}>
                      {l ? (
                        <>
                          <span className={ui.pill} data-tone={l.scheduler_status === "running" ? "blue" : "warn"}>
                            <i aria-hidden="true" />
                            {schedulerLabel(l)}
                          </span>
                          <small>
                            {fmtCount(l.health.pending_count)} queued{l.health.overdue_pending_count ? ` · ${l.health.overdue_pending_count} overdue` : ""}
                          </small>
                        </>
                      ) : (
                        "—"
                      )}
                    </Row>
                    <Row label="Orders 24h">
                      {l ? (
                        <>
                          {fmtCount(l.health.filled_24h_count)} filled <small>{fmtCount(l.health.rejected_24h_count)} rejected</small>
                        </>
                      ) : (
                        "—"
                      )}
                    </Row>
                  </dl>
                </div>
              ) : null}

              {isAdmin ? (
                <div className={styles.healthCol}>
                  <h3>Heartbeats</h3>
                  {/* Last clean tick per loop. The watchdog posts to Discord when one goes quiet, stalls or keeps failing. */}
                  <dl className={styles.rows}>
                    {hb
                      ? hb.schedulers.map((beat) => (
                          <Row key={beat.name} label={beat.label} tone={beat.problem ? "warn" : undefined}>
                            <span className={ui.pill} data-tone={beat.problem ? "warn" : beat.scheduler_status === "running" ? "blue" : "dim"} title={beat.problem_detail ?? beat.scheduler_error_code ?? undefined}>
                              <i aria-hidden="true" />
                              {beatLabel(beat)}
                            </span>
                            <small>
                              {beat.scheduler_last_success_at ? `${ago(beat.scheduler_last_success_at, now)} ago` : beat.scheduler_enabled ? "no clean tick yet" : ""}
                              {beat.consecutive_failures ? ` · ${beat.consecutive_failures} failed` : ""}
                              {beat.retry_at ? ` · retry ${etTime(beat.retry_at, false)}` : ""}
                            </small>
                          </Row>
                        ))
                      : <Row label="—">—</Row>}
                  </dl>
                  {hb ? <p className={styles.muted}>{hb.alerts_configured ? "Alerts go to Discord." : "Alerts are off: DISCORD_ALERT_WEBHOOK_URL isn't set."}</p> : null}
                  {hb?.push ? (
                    <p className={styles.muted}>
                      {hb.push.configured
                        ? `Push is on: ${countOf(hb.push.players, "player")} on ${countOf(hb.push.devices, "device")}, ${fmtCount(hb.push.checkin_reminder_players)} with the check-in reminder. Groups: Market ${fmtCount(hb.push.group_players.market)}, Bets ${fmtCount(hb.push.group_players.bets)}, Social ${fmtCount(hb.push.group_players.social)}, Exchange ${fmtCount(hb.push.group_players.exchange)}.`
                        : "Push is off: the WEB_PUSH_* keys aren't set."}
                    </p>
                  ) : null}
                </div>
              ) : null}

              {canPredictions ? (
                <div className={styles.healthCol}>
                  <h3>Predictions queue</h3>
                  <ul className={styles.queue}>
                    {[
                      { label: "Disputed", value: disputed, anchor: "proposals", tone: disputed ? "warn" : undefined },
                      { label: "Calls in window", value: p ? p.proposals.length - disputed : null, anchor: "proposals" },
                      { label: "Needs a call", value: p?.needs_call.length ?? null, anchor: "needs-call", tone: p?.needs_call.length ? "blue" : undefined },
                      { label: "Approvals", value: p?.queue.length ?? null, anchor: "queue", tone: p?.queue.length ? "blue" : undefined },
                    ].map((row) => (
                      <li key={row.label}>
                        <Link href={`/predictions/manage#${row.anchor}`} data-tone={row.tone}>
                          <span>{row.label}</span>
                          <b>{row.value === null ? "—" : row.value}</b>
                        </Link>
                      </li>
                    ))}
                  </ul>
                  {p ? (
                    <p className={styles.queueFoot}>
                      <b>{p.house.open_markets}</b> open · house worst case <b>{fmtCash(p.house.worst_case_loss)}</b>
                    </p>
                  ) : null}
                </div>
              ) : null}
            </div>
          </Section>

          {isAdmin ? (
            <Section id="activity" title="Activity" hint="Last 24 hours unless it says otherwise">
              <div className={ui.stripWrap}>
                <div className={ui.strip} style={{ ["--cols" as string]: 4 }}>
                  <Link href="/admin/users" className={ui.stat}>
                    <small>Players</small>
                    <b>{fmtCount(s?.users.total)}</b>
                    <em>{s ? `${fmtCount(s.users.verified)} verified` : "\u00a0"}</em>
                  </Link>
                  <div className={ui.stat} data-tone={s?.users.signups_24h ? "blue" : undefined}>
                    <small>Sign-ups</small>
                    <b>{fmtCount(s?.users.signups_24h)}</b>
                    <em>{s ? `${fmtCount(s.users.signups_7d)} this week` : "\u00a0"}</em>
                  </div>
                  <div className={ui.stat}>
                    <small>Active traders</small>
                    <b>{fmtCount(s?.market.active_traders_24h)}</b>
                    <em>{s ? `of ${fmtCount(s.users.total)} players` : "\u00a0"}</em>
                  </div>
                  <div className={ui.stat}>
                    <small>Stock trades</small>
                    <b>{fmtCount(s?.market.trades_24h)}</b>
                    <em>{s ? `${fmtCash(s.market.volume_cash_24h)} traded` : "\u00a0"}</em>
                  </div>
                  <div className={ui.stat}>
                    <small>Game rounds</small>
                    <b>{fmtCount(s?.games.rounds_24h)}</b>
                    <em>{s?.games.rounds_by_game[0] ? `mostly ${s.games.rounds_by_game[0].name}` : "\u00a0"}</em>
                  </div>
                  <div className={ui.stat}>
                    <small>Capsule pulls</small>
                    <b>{fmtCount(s?.games.capsule_pulls_24h)}</b>
                    <em>{s ? `${fmtCash(s.games.capsule_spend_24h)} spent` : "\u00a0"}</em>
                  </div>
                  <div className={ui.stat}>
                    <small>Card pulls</small>
                    <b>{fmtCount(s?.games.card_pulls_24h)}</b>
                    <em>{s ? `${fmtCash(s.games.card_spend_24h)} spent` : "\u00a0"}</em>
                  </div>
                  <Link href="/predictions" className={ui.stat}>
                    <small>Prediction volume</small>
                    <b>{fmtCash(s?.predictions.volume_cash_24h)}</b>
                    <em>{s ? `${fmtCount(s.predictions.trades_24h)} trades · ${fmtCount(s.predictions.traders_24h)} traders` : "\u00a0"}</em>
                  </Link>
                </div>
              </div>
            </Section>
          ) : null}
        </div>

        <aside className={styles.side}>
          <Section title="Tools">
            <ul className={styles.tools}>
              {tools.map((tool) => (
                <li key={tool.label}>
                  <Link href={tool.href}>
                    <b>{tool.label}</b>
                    <span>{tool.line}</span>
                  </Link>
                </li>
              ))}
            </ul>
          </Section>

          {isAdmin && s ? (
            <Section title="Games, 24h" count={s.games.rounds_24h}>
              {s.games.rounds_by_game.length ? (
                <ul className={styles.bars}>
                  {s.games.rounds_by_game.map((game) => (
                    <li key={game.key}>
                      <span>{game.name}</span>
                      <b>{fmtCount(game.rounds)}</b>
                      <i style={{ ["--w" as string]: `${Math.max(4, (game.rounds / Math.max(1, s.games.rounds_by_game[0].rounds)) * 100)}%` }} aria-hidden="true" />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={ui.empty}>No rounds today.</p>
              )}
            </Section>
          ) : null}

          {isAdmin && s ? (
            <Section title="Staff" count={s.users.roles.staff} actions={<Link href="/admin/people" className={styles.sideLink}>Manage →</Link>}>
              <dl className={styles.rows}>
                <Row label="Admins">{fmtCount(s.users.roles.is_admin)}</Row>
                <Row label="Asset managers">{fmtCount(s.users.roles.can_manage_assets)}</Row>
                <Row label="Creators">{fmtCount(s.users.roles.can_create_prediction_markets)}</Row>
                <Row label="Approvers">{fmtCount(s.users.roles.can_approve_prediction_markets)}</Row>
                <Row label="Resolvers">{fmtCount(s.users.roles.can_resolve_prediction_markets)}</Row>
                <Row label="Voiders">{fmtCount(s.users.roles.can_void_prediction_markets)}</Row>
                <Row label="Bookies">{fmtCount(s.users.roles.is_bookie)}</Row>
              </dl>
            </Section>
          ) : null}
        </aside>
      </div>
    </AdminFrame>
  );
}
