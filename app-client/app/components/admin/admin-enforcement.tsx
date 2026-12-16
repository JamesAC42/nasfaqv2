"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ENFORCEMENT_KINDS,
  type AltWatchRules,
  executeEnforcement,
  fetchEnforcementCase,
  type EnforcementAccount,
  type EnforcementCase,
  type EnforcementKind,
  type EnforcementLink,
  type EnforcementResult,
  type EnforcementStock,
  type ReferralEvidence,
  type ReferralStatus,
} from "@/app/components/admin/admin-api";
import { DEFAULT_RULES, KIND_LABEL, linkLines, plural } from "@/app/components/admin/admin-alt-watch";
import { AdminFrame, AdminGate, AdminLoading, useAdminAccess, useNow } from "@/app/components/admin/admin-frame";
import { joined } from "@/app/components/admin/admin-user-actions";
import { Notice, Section, adminErrorText, adminUi as ui, ago, fmtCash, fmtCount } from "@/app/components/admin/admin-ui";
import { apiErrorCode, type ApiError } from "@/app/lib/api";
import altStyles from "@/app/components/admin/admin-alt-watch.module.scss";
import styles from "@/app/components/admin/admin-enforcement.module.scss";

// /admin/enforcement: a case against a list of accounts an admin thinks are one player's alts or an
// organized buying group. What they hold, what ties them together, and one action that bans them
// all, cancels their queued orders and takes every share back for the market. Behind the alt-watch
// flag, like Alt watch, which links here with a group's accounts loaded (?ids=).

const MAX_ACCOUNTS = 100;
const REASON_MAX = 280;
const DEFAULT_REASON = "Alt accounts and organized buying groups are against the rules. Your shares have been returned to the market.";
/** Stocks and pairs shown before "Show all". */
const STOCKS_SHOWN = 12;
const LINKS_SHOWN = 30;
/** Accounts younger than this many days get flagged as new, as on Alt watch. */
const NEW_DAYS = 14;

type CaseRequest = { accounts: string[] } | { user_ids: number[] };
type SortKey = "shares" | "value" | "joined";
type Sort = { key: SortKey; dir: "asc" | "desc" };

const KIND_NAME: Record<EnforcementKind, string> = { ...KIND_LABEL, referral: "Invite inside the list" };

/** "12 hand-off pairs": how many pairs each kind ties together. */
const KIND_COUNT: Record<EnforcementKind, (n: number) => string> = {
  credit: (n) => `${plural(n, "pair")} with Credit between them`,
  handoff: (n) => plural(n, "hand-off pair"),
  orders: (n) => `${plural(n, "pair")} ordering together`,
  sessions: (n) => `${plural(n, "pair")} signing in together`,
  place: (n) => plural(n, "shared place"),
  lookalike: (n) => plural(n, "look-alike pair"),
  referral: (n) => `${plural(n, "invite")} inside the list`,
};

/** One plain line per kind, for the summary and the chips' tooltips. */
const KIND_HINT: Record<EnforcementKind, string> = {
  credit: "Credit moved between them: card sales, direct trades, staked duels or bets on opposite sides of a pool.",
  handoff: "One sold a stock and the other bought about as many right after.",
  orders: "They ordered the same stock on the same side within seconds of each other, away from ticks.",
  sessions: "They signed in within minutes of each other, like one person switching accounts.",
  place: "They used the same IP address or the same browser.",
  lookalike: "The same username stem, or the same inbox name at the same email domain.",
  referral: "One invited the other.",
};

/** Why an invite bonus was held back (market.referrals.reason). */
const REFERRAL_REASON: Record<string, string> = {
  shared_ip: "shared IP",
  self: "invited themself",
  suspended: "suspended",
  unverified: "email not verified",
  no_trade: "never traded",
  feature_off: "invites were off",
  ip_check_off: "IP check was off",
  too_new: "too new",
  sharer_rewards_off: "inviter rewards were off",
  weekly_cap: "weekly cap",
};

const REFERRAL_STATUS: Record<ReferralStatus, string> = { pending: "is pending", paid: "was paid", refused: "was refused", expired: "expired" };

const BLOCKED_TEXT = { admin: "Admin: can’t be banned here", self: "That’s you" } as const;

// ── Wording ─────────────────────────────────────────────────────────────────

const referralReason = (reason: string | null) => (reason ? (REFERRAL_REASON[reason] ?? reason.replaceAll("_", " ")) : null);

/** Shares can be fractional; show up to two places. */
const fmtShares = (value: number | null | undefined) =>
  value === null || value === undefined || !Number.isFinite(value) ? "—" : value.toLocaleString("en-US", { maximumFractionDigits: 2 });

/** A percent that's already 0-100, to one decimal place at most. */
const percent = (value: number | null | undefined) =>
  value === null || value === undefined || !Number.isFinite(value) ? "—" : `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;

/** The viewer's own clock: "3:05 PM", with the date when it isn't today. */
function localTime(value: string, now: number) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  const time = date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${time}`;
}

/** "12d ago", "3h ago". */
const agoText = (value: string | null, now: number) => (value ? `${ago(value, now)} ago` : "never");

const sum = (accounts: EnforcementAccount[], pick: (account: EnforcementAccount) => number) => accounts.reduce((total, account) => total + (pick(account) || 0), 0);

/**
 * What the admin pasted, as names and ids. Commas, semicolons and new lines always separate; spaces
 * do too unless one of those is used, since a username can have a space in it.
 */
function parseList(text: string) {
  const pieces = /[\n,;]/.test(text) ? text.split(/[\n,;]+/) : text.split(/\s+/);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of pieces) {
    const entry = piece.trim().replace(/\s+/g, " ");
    if (!entry || seen.has(entry.toLowerCase())) continue;
    seen.add(entry.toLowerCase());
    out.push(entry);
  }
  return out;
}

/** ?ids=3,1,2 → [1, 2, 3]: unique positive whole numbers. */
function parseIds(value: string) {
  const ids = value
    .split(",")
    .map((part) => Number(part.trim()))
    .filter((id) => Number.isSafeInteger(id) && id > 0);
  return [...new Set(ids)].sort((a, b) => a - b);
}

const sortedIds = (accounts: { id: number }[]) => accounts.map((account) => account.id).sort((a, b) => a - b);

/** The API's codes for the case and the action → what the admin should do about it. */
function errorText(caught: unknown, phrase: string) {
  const code = apiErrorCode(caught);
  const field = (caught as Partial<ApiError> | null)?.body?.field;
  switch (code) {
    case "not_found":
      return "Enforcement isn’t on for your account (the alt-watch flag), or the API doesn’t have it yet.";
    case "invalid_case":
      if (field === "too_many") return `${MAX_ACCOUNTS} accounts at most. Split the list.`;
      if (field === "accounts") return "Paste at least one username or account id.";
      if (field === "user_ids") return "Those aren’t account ids. Check the list and load it again.";
      return "The API didn’t accept this case. Reload it and try again.";
    case "confirm_mismatch":
      return `Type ${phrase} exactly to confirm.`;
    case "reason_required":
      return "Say why. The banned players see the reason.";
    case "cannot_suspend_admin":
      return `${typeof field === "string" && field ? field : "One of these accounts"} is an admin. Untick them, or take admin away first.`;
    case "cannot_suspend_self":
      return "That’s your own account. Untick it.";
    case "user_not_found":
      return "An account on this list doesn’t exist any more. Reload the case.";
    case "case_changed":
      return "What these accounts hold changed since you loaded the case. Reload it, check the numbers and confirm again.";
    case "market_busy":
      return "The market is busy right now (a tick or an order batch is running). Try again in a moment.";
    default:
      return adminErrorText(caught);
  }
}

// ── Pieces ──────────────────────────────────────────────────────────────────

function Stat({ label, value, note, tone }: { label: string; value: ReactNode; note?: ReactNode; tone?: "warn" | "blue" | "dim" }) {
  return (
    <div className={ui.stat} data-tone={tone}>
      <small>{label}</small>
      <b>{value}</b>
      <em>{note ?? " "}</em>
    </div>
  );
}

/** One stock: its max supply as a bar, split into this list's shares, other players' and the rest. */
function StockRow({ stock }: { stock: EnforcementStock }) {
  const whole = Math.max(stock.max_supply, stock.held_by_players, 1);
  const group = (100 * stock.case_shares) / whole;
  const others = (100 * stock.held_by_others) / whole;
  const rest = Math.max(0, stock.max_supply - stock.held_by_players);
  return (
    <li className={styles.stock}>
      <p className={styles.stockHead}>
        <b>{stock.symbol}</b>
        <span className={styles.stockName}>{stock.display_name}</span>
        {stock.trading_state === "buyback" ? (
          <span className={ui.pill} data-tone="warn" title="This stock is in buyback.">
            Buyback
          </span>
        ) : null}
        <span className={styles.stockShare}>
          <b>{fmtShares(stock.case_shares)}</b> shares · <b>{percent(stock.pct_of_max)}</b> of max
        </span>
      </p>
      <div
        className={styles.bar}
        role="img"
        aria-label={`${stock.symbol}: this list holds ${fmtShares(stock.case_shares)} of ${fmtShares(stock.max_supply)} max shares, other players ${fmtShares(stock.held_by_others)}, ${fmtShares(rest)} not held by players.`}
      >
        <i data-part="group" style={{ width: `${group}%` }} />
        <i data-part="others" style={{ width: `${others}%` }} />
      </div>
      <p className={styles.stockFoot}>
        <span>{plural(stock.holders, "holder")} on the list</span>
        <span>{percent(stock.pct_of_held)} of what players hold</span>
        <span>{fmtCash(stock.value)}</span>
        <span className={styles.forSale}>
          For sale: <b>{fmtShares(stock.for_sale_now)}</b> now <span aria-hidden="true">→</span>
          <span className={ui.srOnly}>,</span> <b>{fmtShares(stock.for_sale_after)}</b> after the release
        </span>
      </p>
    </li>
  );
}

function SortHeader({ label, column, sort, onSort, className }: { label: string; column: SortKey; sort: Sort; onSort: (sort: Sort) => void; className?: string }) {
  const active = sort.key === column;
  return (
    <th scope="col" className={className} aria-sort={active ? (sort.dir === "asc" ? "ascending" : "descending") : "none"}>
      <button type="button" onClick={() => onSort({ key: column, dir: active ? (sort.dir === "asc" ? "desc" : "asc") : "desc" })}>
        {label}
        <span aria-hidden="true">{active ? (sort.dir === "asc" ? " ↑" : " ↓") : ""}</span>
      </button>
    </th>
  );
}

function SuspensionPill({ account, now }: { account: EnforcementAccount; now: number }) {
  const suspension = account.suspension;
  if (!suspension) return null;
  if (suspension.permanent || !suspension.until) {
    return (
      <span className={ui.pill} data-tone="warn" title={suspension.reason ?? undefined}>
        Banned
      </span>
    );
  }
  return (
    <span className={ui.pill} data-tone="warn" title={suspension.reason ?? undefined}>
      Suspended until {localTime(suspension.until, now)}
    </span>
  );
}

function AccountRow({ account, checked, onToggle, now }: { account: EnforcementAccount; checked: boolean; onToggle: (id: number) => void; now: number }) {
  const days = Math.max(0, Math.floor((now - Date.parse(account.created_at)) / 86_400_000));
  const invite = account.referred_by;
  return (
    <tr data-off={!checked || undefined}>
      <td className={styles.pick}>
        <input
          type="checkbox"
          checked={checked}
          disabled={Boolean(account.blocked)}
          title={account.blocked ? BLOCKED_TEXT[account.blocked] : undefined}
          aria-label={account.blocked ? `${account.username}: ${BLOCKED_TEXT[account.blocked]}` : `Include ${account.username}`}
          onChange={() => onToggle(account.id)}
        />
      </td>
      <td className={styles.who}>
        <Link href={`/admin/users/${account.id}`}>{account.username}</Link>
        {account.blocked === "admin" ? (
          <span className={ui.pill} data-tone="dim" title={BLOCKED_TEXT.admin}>
            Admin
          </span>
        ) : account.blocked === "self" ? (
          <span className={ui.pill} data-tone="dim" title={BLOCKED_TEXT.self}>
            You
          </span>
        ) : null}
        <SuspensionPill account={account} now={now} />
      </td>
      <td title={new Date(account.created_at).toLocaleString()}>
        <span className={styles.age} data-new={days < NEW_DAYS || undefined}>
          {fmtCount(days)}d
        </span>{" "}
        <small className={styles.sub}>{joined(account.created_at)}</small>
      </td>
      <td>{agoText(account.last_seen_at, now)}</td>
      <td>
        {account.email_verified ? (
          <span className={ui.pill} data-tone="blue">
            Yes
          </span>
        ) : (
          <span className={ui.pill} data-tone="dim">
            No
          </span>
        )}
      </td>
      <td className={styles.num}>{fmtShares(account.shares)}</td>
      <td className={styles.num}>{fmtCash(account.holdings_value)}</td>
      <td className={styles.num}>{fmtCount(account.stocks)}</td>
      <td className={styles.num}>{account.pending_orders ? fmtCount(account.pending_orders) : "—"}</td>
      <td className={styles.num}>{fmtCash(account.cash)}</td>
      <td className={styles.num}>{fmtCount(account.credit)}</td>
      <td className={styles.invite}>
        {invite ? (
          <>
            <Link href={`/admin/users/${invite.id}`} data-in-case={invite.in_case || undefined} title={invite.in_case ? "The inviter is on this list too" : undefined}>
              {invite.username}
            </Link>
            <small className={styles.sub} data-tone={invite.status === "refused" ? "warn" : undefined}>
              {invite.status}
              {invite.reason && invite.status !== "paid" ? `: ${referralReason(invite.reason)}` : ""}
            </small>
          </>
        ) : (
          <span className={styles.dim}>—</span>
        )}
      </td>
      <td className={styles.num}>{account.referrals_paid ? fmtCount(account.referrals_paid) : "—"}</td>
    </tr>
  );
}

/** A pair's lines: Alt watch's wording, plus the invite between them. */
function pairLines(link: EnforcementLink, nameOf: (id: number) => string, rules: AltWatchRules) {
  const lines: { key: string; text: string; detail?: string }[] = linkLines(link, nameOf, rules).map((line, index) => ({ key: `${line.kind}-${index}`, text: line.text, detail: line.detail }));
  const invite: ReferralEvidence | undefined = link.evidence.referral;
  if (link.kinds.includes("referral") && invite) {
    const reason = invite.status !== "paid" ? referralReason(invite.reason) : null;
    lines.push({
      key: "referral",
      text: `${nameOf(invite.from)} invited ${nameOf(invite.to)}`,
      detail: [
        `${nameOf(invite.to)}’s invite bonus ${REFERRAL_STATUS[invite.status] ?? invite.status}${reason ? ` (${reason})` : ""}`,
        invite.paid_to_inviter ? `${nameOf(invite.from)} was paid for the invite` : `${nameOf(invite.from)} wasn’t paid for it`,
      ].join(" · "),
    });
  }
  return lines;
}

function ResultCard({ result, released, holdOn, now, onBack }: { result: EnforcementResult; released: boolean; holdOn: boolean; now: number; onBack: () => void }) {
  if (result.noop) {
    return (
      <section className={styles.result} aria-live="polite">
        <h2>Nothing left to do</h2>
        <p className={styles.resultLine}>
          Already banned, {released ? "nothing held, " : ""}no queued orders and nobody signed in. Nothing changed.
        </p>
        <p className={styles.resultLinks}>
          <Link href="/admin/moderation">Admin log →</Link>
          <button type="button" className={ui.btnGhost} onClick={onBack}>
            Back to the action
          </button>
        </p>
      </section>
    );
  }
  return (
    <section className={styles.result} aria-live="polite">
      <h2>Done</h2>
      <div className={ui.stripWrap}>
        <div className={ui.strip} style={{ ["--cols" as string]: 4, ["--cols-tablet" as string]: 2 }}>
          <Stat label="Banned" value={fmtCount(result.suspended)} note={result.already_suspended ? `${fmtCount(result.already_suspended)} already were` : "permanently"} tone="warn" />
          <Stat label="Signed out" value={fmtCount(result.sessions_revoked)} note="sessions" />
          <Stat label="Orders cancelled" value={fmtCount(result.orders_cancelled)} note={result.cash_released ? `${fmtCash(result.cash_released, 2)} held Cash returned` : undefined} />
          <Stat label="Shares taken back" value={fmtShares(result.shares_released)} note={`in ${plural(result.stocks.length, "stock")}`} tone={result.shares_released ? "blue" : undefined} />
        </div>
      </div>
      {result.release_at ? (
        <p className={styles.resultLine}>
          They go back on sale {holdOn ? <>at <b>{localTime(result.release_at, now)}</b> (the next tick)</> : "right away"}.
        </p>
      ) : result.shares_released ? null : (
        <p className={styles.resultLine}>No shares were taken back.</p>
      )}
      {result.stocks.length ? (
        <ul className={styles.resultStocks}>
          {result.stocks.map((stock) => (
            <li key={stock.symbol}>
              <b>{stock.symbol}</b>
              <span>{fmtShares(stock.shares)} back</span>
              <small>{fmtShares(stock.for_sale_after)} for sale after</small>
            </li>
          ))}
        </ul>
      ) : null}
      {result.straggler_error ? (
        <Notice>
          The bans and shares went through, but cancelling orders they queued while it ran failed ({result.straggler_error}). Go back to the action and press it again: it only does
          what’s left.
        </Notice>
      ) : null}
      <p className={styles.resultLinks}>
        <Link href="/admin/moderation">See it in the admin log →</Link>
        <button type="button" className={ui.btnGhost} onClick={onBack}>
          Back to the action
        </button>
      </p>
    </section>
  );
}

// ── The page ────────────────────────────────────────────────────────────────

function EnforcementPage() {
  const access = useAdminAccess();
  const now = useNow(30_000);
  const router = useRouter();
  const pathname = usePathname() || "/admin/enforcement";
  const params = useSearchParams();
  const idsParam = params.get("ids") ?? "";

  const [text, setText] = useState("");
  const [report, setReport] = useState<EnforcementCase | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [sort, setSort] = useState<Sort>({ key: "shares", dir: "desc" });
  const [allStocks, setAllStocks] = useState(false);
  const [allLinks, setAllLinks] = useState(false);
  const [reason, setReason] = useState(DEFAULT_REASON);
  const [release, setRelease] = useState(true);
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [actError, setActError] = useState<{ text: string; reload: boolean } | null>(null);
  /** The last action's outcome, and whether it was told to take shares back. */
  const [result, setResult] = useState<{ outcome: EnforcementResult; released: boolean } | null>(null);
  /** The loaded case's ids, as the URL has them ("1,2,3"). */
  const loadedKey = useRef("");
  /** Only the latest load lands. */
  const loadSeq = useRef(0);

  const load = useCallback(
    async (body: CaseRequest, options: { fillText?: boolean; keepResult?: boolean } = {}) => {
      const seq = ++loadSeq.current;
      setLoading(true);
      setLoadError(null);
      setActError(null);
      if (!options.keepResult) setResult(null);
      try {
        const data = await fetchEnforcementCase(body);
        if (seq !== loadSeq.current) return;
        const key = sortedIds(data.accounts).join(",");
        // The same accounts again (a reload, or after the action): keep what the admin unticked.
        const sameList = key === loadedKey.current;
        loadedKey.current = key;
        const actionableIds = data.accounts.filter((account) => !account.blocked).map((account) => account.id);
        setReport(data);
        setSelected((current) => new Set(sameList ? actionableIds.filter((id) => current.has(id)) : actionableIds));
        setConfirmText("");
        setAllStocks(false);
        setAllLinks(false);
        if (options.fillText) setText(data.accounts.map((account) => account.username).join("\n"));
        // The URL names the loaded accounts, so the link can go to another admin.
        router.replace(key ? `${pathname}?ids=${key}` : pathname, { scroll: false });
      } catch (caught) {
        if (seq !== loadSeq.current) return;
        setLoadError(errorText(caught, ""));
        // A link's ids that didn't load stay in the box, so Load can try again.
        if (options.fillText && "user_ids" in body) setText((current) => (current.trim() ? current : body.user_ids.map((id) => `#${id}`).join("\n")));
      } finally {
        if (seq === loadSeq.current) setLoading(false);
      }
    },
    [pathname, router],
  );

  // ?ids= from a shared link or Alt watch: load those, unless they're the case already on screen.
  const ready = access.initialized && access.isAdmin;
  useEffect(() => {
    if (!ready) return;
    const ids = parseIds(idsParam);
    const key = ids.join(",");
    if (!key || key === loadedKey.current) return;
    const timer = setTimeout(() => void load({ user_ids: ids }, { fillText: true }), 0);
    return () => clearTimeout(timer);
  }, [ready, idsParam, load]);

  const accounts = useMemo(() => report?.accounts ?? [], [report]);
  const chosen = useMemo(() => accounts.filter((account) => !account.blocked && selected.has(account.id)), [accounts, selected]);
  const actionable = useMemo(() => accounts.filter((account) => !account.blocked), [accounts]);

  const rows = useMemo(() => {
    const value = (account: EnforcementAccount) => (sort.key === "shares" ? account.shares : sort.key === "value" ? account.holdings_value : Date.parse(account.created_at));
    const sign = sort.dir === "asc" ? 1 : -1;
    return [...accounts].sort((a, b) => sign * (value(a) - value(b)) || a.id - b.id);
  }, [accounts, sort]);

  if (!access.initialized) return <AdminLoading title="Enforcement" />;
  if (!access.isAdmin) return <AdminGate title="Enforcement" signedIn={access.signedIn} need="admins" headline="Admins only." />;

  const list = parseList(text);
  const phrase = `BAN ${chosen.length}`;

  // The preview, from the ticked accounts only.
  const chosenShares = Math.round(sum(chosen, (account) => account.shares) * 1e4) / 1e4;
  const chosenOrders = sum(chosen, (account) => account.pending_orders);
  const chosenHeldCash = sum(chosen, (account) => account.held_cash);
  const alreadyBanned = chosen.filter((account) => account.suspension?.permanent).length;
  const holders = accounts.filter((account) => account.shares > 0);
  const chosenHolders = chosen.filter((account) => account.shares > 0);
  // The stocks the ticked accounts hold between them.
  const chosenStockIds = new Set(chosenHolders.flatMap((account) => (account.holdings ?? []).map((holding) => holding.asset_id)));
  const stockCount = chosenStockIds.size;
  // Stocks frozen in a buyback sell nothing until the weekly review ends it, held shares included.
  const frozenSymbols = (report?.stocks ?? []).filter((stock) => stock.trading_state === "buyback" && chosenStockIds.has(stock.asset_id)).map((stock) => stock.symbol);
  // Some account that holds shares is unticked: the holdings view counts more than the action takes.
  const partial = chosenHolders.length !== holders.length;
  const releaseAt = report ? new Date(report.hold.release_at).getTime() : 0;

  const missing = [
    !chosen.length ? "tick at least one account" : null,
    !reason.trim() ? "write a reason" : null,
    chosen.length && confirmText.trim() !== phrase ? `type ${phrase}` : null,
  ].filter((part): part is string => Boolean(part));
  const canAct = Boolean(report) && !loading && !busy && !missing.length && reason.length <= REASON_MAX;

  const toggle = (id: number) =>
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const allTicked = actionable.length > 0 && chosen.length === actionable.length;

  const submitList = () => {
    if (!list.length) return;
    if (list.length > MAX_ACCOUNTS) {
      setLoadError(`${MAX_ACCOUNTS} accounts at most. Split the list.`);
      return;
    }
    void load({ accounts: list });
  };

  const reloadCase = (ids = accounts.map((account) => account.id)) => {
    if (ids.length) void load({ user_ids: ids }, { fillText: true });
  };

  const act = async () => {
    if (!report || !canAct) return;
    setBusy(true);
    setActError(null);
    try {
      const outcome = await executeEnforcement({
        user_ids: sortedIds(chosen),
        reason: reason.trim(),
        confirm: confirmText.trim(),
        release_shares: release,
        expect_shares: chosenShares,
      });
      setResult({ outcome, released: release });
      setConfirmText("");
      // The table catches up: suspensions, no shares, no orders.
      void load({ user_ids: accounts.map((account) => account.id) }, { keepResult: true });
    } catch (caught) {
      const code = apiErrorCode(caught);
      setActError({ text: errorText(caught, phrase), reload: code === "case_changed" || code === "user_not_found" || code === "invalid_case" });
    } finally {
      setBusy(false);
    }
  };

  // What ties them together.
  const names = new Map(accounts.map((account) => [account.id, account.username]));
  const nameOf = (id: number) => names.get(id) ?? `#${id}`;
  const links = report?.links ?? [];
  const kindCounts = ENFORCEMENT_KINDS.map((kind) => ({ kind, n: links.filter((link) => link.kinds.includes(kind)).length })).filter((entry) => entry.n > 0);
  const tied = new Set(links.flatMap((link) => [link.a, link.b]));
  const loose = accounts.filter((account) => !tied.has(account.id));
  const shownLinks = allLinks ? links : links.slice(0, LINKS_SHOWN);
  const stocks = report?.stocks ?? [];
  const shownStocks = allStocks ? stocks : stocks.slice(0, STOCKS_SHOWN);

  return (
    <AdminFrame
      title="Enforcement"
      blurb="Build a case against accounts you think are one player’s alts or an organized buying group: what they hold, what ties them together, and one action that bans them all and takes their shares back for the market."
    >
      <form
        className={styles.loader}
        onSubmit={(event) => {
          event.preventDefault();
          submitList();
        }}
      >
        <label className={ui.field}>
          <span>Accounts</span>
          <textarea
            className={`${ui.input} ${styles.list}`}
            value={text}
            rows={4}
            spellCheck={false}
            autoComplete="off"
            placeholder={"Usernames or ids, one per line or separated by commas\nname_one, name_two, #1234"}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
                event.preventDefault();
                submitList();
              }
            }}
          />
        </label>
        <div className={styles.loaderSide}>
          <button type="submit" className={ui.btnPrimary} disabled={loading || !list.length}>
            {loading ? "Loading…" : "Load"}
          </button>
          <small className={styles.sub}>
            {list.length ? plural(list.length, "entry", "entries") : "Nothing yet"} · {MAX_ACCOUNTS} at most. Names with a space need a line of their own.
          </small>
        </div>
      </form>

      {loadError ? <Notice>{loadError}</Notice> : null}
      {report?.not_found.length ? (
        <Notice>
          Left out, since no account matches {report.not_found.length === 1 ? "it" : `these ${fmtCount(report.not_found.length)}`}:{" "}
          {report.not_found.map((entry, index) => (
            <span key={entry}>
              {index ? ", " : ""}
              <b className={styles.missing}>{entry}</b>
            </span>
          ))}
          .
        </Notice>
      ) : null}

      {!report ? (
        <p className={ui.empty}>{loading ? "Loading the case…" : "Paste the accounts above and load them, or open a group from Alt watch."}</p>
      ) : !accounts.length ? (
        <p className={ui.empty}>None of those matched an account.</p>
      ) : (
        <>
          <p className={styles.meta}>
            Worked out {ago(report.generated_at, now)} ago
            <button type="button" className={ui.btnGhost} disabled={loading} onClick={() => reloadCase()}>
              {loading ? "Reloading…" : "Reload"}
            </button>
          </p>

          <div className={ui.stripWrap}>
            <div className={ui.strip} style={{ ["--cols" as string]: 5, ["--cols-tablet" as string]: 3 }}>
              <Stat
                label="Accounts"
                value={fmtCount(report.totals.accounts)}
                note={[
                  report.totals.blocked ? `${fmtCount(report.totals.blocked)} can’t be banned here` : null,
                  report.totals.already_suspended ? `${fmtCount(report.totals.already_suspended)} already suspended` : null,
                ]
                  .filter(Boolean)
                  .join(" · ") || `${fmtCount(report.totals.actionable)} can be banned`}
              />
              <Stat label="Shares held" value={fmtShares(report.totals.shares)} note={`${percent(report.totals.pct_of_player_held)} of all player-held shares`} tone="warn" />
              <Stat label="Value" value={fmtCash(report.totals.holdings_value)} note="at mid prices now" />
              <Stat label="Stocks" value={fmtCount(report.totals.stocks)} note={stocks[0] ? `most: ${stocks[0].symbol}, ${percent(stocks[0].pct_of_max)} of max` : undefined} />
              <Stat
                label="Queued orders"
                value={fmtCount(report.totals.pending_orders)}
                note={report.totals.held_cash ? `${fmtCash(report.totals.held_cash, 2)} Cash held for them` : undefined}
                tone={report.totals.pending_orders ? undefined : "dim"}
              />
            </div>
          </div>

          <Section
            title="What they hold"
            count={stocks.length}
            hint={partial ? "Every account on the list, ticked or not. Biggest share of max first." : "Biggest share of max first."}
          >
            {stocks.length ? (
              <>
                <p className={styles.legend} aria-hidden="true">
                  <span>
                    <i data-part="group" />
                    This list
                  </span>
                  <span>
                    <i data-part="others" />
                    Other players
                  </span>
                  <span>
                    <i data-part="rest" />
                    Not held by players
                  </span>
                </p>
                <ul className={styles.stocks}>
                  {shownStocks.map((stock) => (
                    <StockRow key={stock.asset_id} stock={stock} />
                  ))}
                </ul>
                {stocks.length > STOCKS_SHOWN ? (
                  <button type="button" className={ui.btnGhost} onClick={() => setAllStocks((value) => !value)}>
                    {allStocks ? "Show fewer" : `Show all ${fmtCount(stocks.length)} stocks`}
                  </button>
                ) : null}
              </>
            ) : (
              <p className={ui.empty}>They hold no shares.</p>
            )}
          </Section>

          <Section title="Accounts" count={accounts.length} hint={`${fmtCount(chosen.length)} ticked. Unticked accounts are left alone.`}>
            <div className={styles.tableWrap}>
              <table className={styles.table}>
                <thead>
                  <tr>
                    <th scope="col" className={styles.pick}>
                      <input
                        type="checkbox"
                        aria-label="Tick every account that can be banned"
                        checked={allTicked}
                        disabled={!actionable.length}
                        ref={(element) => {
                          if (element) element.indeterminate = chosen.length > 0 && !allTicked;
                        }}
                        onChange={() => setSelected(allTicked ? new Set() : new Set(actionable.map((account) => account.id)))}
                      />
                    </th>
                    <th scope="col">Account</th>
                    <SortHeader label="Joined" column="joined" sort={sort} onSort={setSort} />
                    <th scope="col">Last seen</th>
                    <th scope="col">Verified</th>
                    <SortHeader label="Shares" column="shares" sort={sort} onSort={setSort} className={styles.num} />
                    <SortHeader label="Value" column="value" sort={sort} onSort={setSort} className={styles.num} />
                    <th scope="col" className={styles.num}>
                      Stocks
                    </th>
                    <th scope="col" className={styles.num}>
                      Queued
                    </th>
                    <th scope="col" className={styles.num}>
                      Cash
                    </th>
                    <th scope="col" className={styles.num}>
                      Credit
                    </th>
                    <th scope="col">Invited by</th>
                    <th scope="col" className={styles.num}>
                      Invites paid
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((account) => (
                    <AccountRow key={account.id} account={account} checked={!account.blocked && selected.has(account.id)} onToggle={toggle} now={now} />
                  ))}
                </tbody>
                <tfoot>
                  <tr>
                    <td />
                    <th scope="row" colSpan={4}>
                      Ticked: {plural(chosen.length, "account")}
                    </th>
                    <td className={styles.num}>{fmtShares(chosenShares)}</td>
                    <td className={styles.num}>{fmtCash(sum(chosen, (account) => account.holdings_value))}</td>
                    <td />
                    <td className={styles.num}>{chosenOrders ? fmtCount(chosenOrders) : "—"}</td>
                    <td className={styles.num}>{fmtCash(sum(chosen, (account) => account.cash))}</td>
                    <td className={styles.num}>{fmtCount(sum(chosen, (account) => account.credit))}</td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              </table>
            </div>
          </Section>

          <Section
            title="What ties them together"
            count={links.length}
            hint={`Pairs on this list tied by Alt watch’s evidence (last ${fmtCount(report.evidence_days)} days) or by an invite.`}
          >
            {report.links_error ? (
              <Notice tone="info">
                {report.links_error === "timeout" ? "Reading the evidence took too long" : "The evidence couldn’t be read just now"}, so no automatic links are shown. Everything else on
                the page is complete; reload to try again.
              </Notice>
            ) : null}
            {kindCounts.length ? (
              <ul className={styles.kindCounts}>
                {kindCounts.map(({ kind, n }) => (
                  <li key={kind}>
                    <span className={ui.pill} data-tone="blue">
                      {KIND_NAME[kind]}
                    </span>
                    <b>{KIND_COUNT[kind](n)}</b>
                    <span>{KIND_HINT[kind]}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            {links.length ? (
              <>
                {loose.length ? (
                  <p className={styles.loose}>
                    Nothing automatic ties {loose.length === 1 ? "this account" : `these ${fmtCount(loose.length)}`} to the rest:{" "}
                    {loose.map((account, index) => (
                      <span key={account.id}>
                        {index ? ", " : ""}
                        <Link href={`/admin/users/${account.id}`}>{account.username}</Link>
                      </span>
                    ))}
                    .
                  </p>
                ) : (
                  <p className={styles.loose}>Every account on the list is tied to at least one other.</p>
                )}
                <ul className={`${altStyles.links} ${styles.pairs}`}>
                  {shownLinks.map((link) => (
                    <li key={`${link.a}-${link.b}`} className={altStyles.link}>
                      <p className={altStyles.pair}>
                        <b>{nameOf(link.a)}</b> <span aria-hidden="true">↔</span>
                        <span className={ui.srOnly}>and</span> <b>{nameOf(link.b)}</b>{" "}
                        {link.kinds.map((kind) => (
                          <span key={kind} className={ui.pill} data-tone="blue" title={KIND_HINT[kind]}>
                            {KIND_NAME[kind]}
                          </span>
                        ))}
                      </p>
                      <ul className={altStyles.why}>
                        {pairLines(link, nameOf, report.rules ?? DEFAULT_RULES).map((line) => (
                          <li key={line.key}>
                            {line.text}
                            {line.detail ? <span className={altStyles.detail}>{line.detail}</span> : null}
                          </li>
                        ))}
                      </ul>
                    </li>
                  ))}
                </ul>
                {links.length > LINKS_SHOWN ? (
                  <button type="button" className={ui.btnGhost} onClick={() => setAllLinks((value) => !value)}>
                    {allLinks ? "Show fewer" : `Show all ${fmtCount(links.length)} pairs`}
                  </button>
                ) : null}
              </>
            ) : report.links_error ? null : (
              <p className={ui.empty}>
                {accounts.length === 1
                  ? "One account: there’s nothing to tie together."
                  : `Nothing automatic ties these accounts together in the last ${fmtCount(report.evidence_days)} days. The case rests on what admins found themselves.`}
              </p>
            )}
          </Section>

          {result ? (
            <ResultCard result={result.outcome} released={result.released} holdOn={report.hold.on} now={now} onBack={() => setResult(null)} />
          ) : (
            <form
              className={styles.action}
              aria-labelledby="enforce-h"
              onSubmit={(event) => {
                event.preventDefault();
                void act();
              }}
            >
              <header className={styles.actionHead}>
                <h2 id="enforce-h">Ban and take back shares</h2>
                <span>Only the ticked accounts. Admins and you are never included.</span>
              </header>
              <div className={styles.actionBody}>
                <label className={ui.field}>
                  <span>
                    Reason · {reason.length}/{REASON_MAX}
                  </span>
                  <textarea
                    className={`${ui.input} ${styles.reason}`}
                    value={reason}
                    rows={3}
                    maxLength={REASON_MAX}
                    required
                    onChange={(event) => setReason(event.target.value)}
                  />
                  <small className={styles.sub}>The banned players see this when they sign in. It also goes in the admin log.</small>
                </label>

                <label className={styles.check}>
                  <input type="checkbox" checked={release} onChange={(event) => setRelease(event.target.checked)} />
                  <span>
                    <b>Take back all their shares</b>
                    <small className={styles.sub}>They go back to the market for other players to buy. No Cash is paid for them.</small>
                  </span>
                </label>

                <ul className={styles.preview}>
                  <li>
                    Bans <b>{plural(chosen.length, "account")}</b> permanently and signs them out
                    {alreadyBanned ? ` (${fmtCount(alreadyBanned)} already ${alreadyBanned === 1 ? "is" : "are"} banned)` : ""}.
                  </li>
                  <li>
                    {chosenOrders ? (
                      <>
                        Cancels <b>{plural(chosenOrders, "queued order")}</b>
                        {chosenHeldCash ? <> (returns {fmtCash(chosenHeldCash, 2)} held Cash to those accounts)</> : null}.
                      </>
                    ) : (
                      "No queued orders to cancel."
                    )}
                  </li>
                  <li>
                    {!release ? (
                      <>
                        Leaves their shares where they are: <b>{fmtShares(chosenShares)}</b> stay held.
                      </>
                    ) : chosenShares > 0 ? (
                      <>
                        Takes back <b>{fmtShares(chosenShares)} shares</b> in{" "}
                        <b>{plural(stockCount, "stock")}</b> (no Cash paid for them). They go back on sale{" "}
                        {!report.hold.on || releaseAt <= now ? (
                          report.hold.on ? (
                            "at the next tick"
                          ) : (
                            "right away"
                          )
                        ) : (
                          <>
                            at <b>{localTime(report.hold.release_at, now)}</b> (the next tick)
                          </>
                        )}
                        .
                        {frozenSymbols.length ? (
                          <> {frozenSymbols.join(", ")} {frozenSymbols.length === 1 ? "is" : "are"} frozen in a buyback, so {frozenSymbols.length === 1 ? "its" : "their"} shares wait for the weekly review.</>
                        ) : null}
                      </>
                    ) : (
                      "They hold no shares."
                    )}
                  </li>
                  <li className={styles.warning}>
                    This can’t be undone: once other players buy the shares there’s no giving them back. Lifting a ban is still possible per account on its page.
                  </li>
                </ul>

                {partial && release && chosen.length ? (
                  <p className={styles.partial}>
                    Some accounts that hold shares aren’t ticked, so the holdings above count more than this takes back.{" "}
                    <button type="button" className={ui.btnGhost} disabled={loading} onClick={() => reloadCase(sortedIds(chosen))}>
                      Reload with only the ticked accounts
                    </button>
                  </p>
                ) : null}

                <label className={ui.field}>
                  <span>
                    Type <b className={styles.phrase}>{phrase}</b> to confirm
                  </span>
                  <input
                    className={`${ui.input} ${styles.confirm}`}
                    value={confirmText}
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={phrase}
                    onChange={(event) => setConfirmText(event.target.value)}
                  />
                </label>

                {actError ? <Notice>{actError.text}</Notice> : null}
                {actError?.reload ? (
                  <p className={styles.retry}>
                    <button type="button" className={ui.btn} disabled={loading} onClick={() => reloadCase()}>
                      {loading ? "Reloading…" : "Reload the case"}
                    </button>
                  </p>
                ) : null}

                <div className={styles.go}>
                  <button type="submit" className={styles.big} disabled={!canAct}>
                    {busy ? "Banning…" : release && chosenShares > 0 ? `Ban ${plural(chosen.length, "account")} and take back their shares` : `Ban ${plural(chosen.length, "account")}`}
                  </button>
                  {missing.length && !busy ? <small className={styles.sub}>To go on: {missing.join(", ")}.</small> : null}
                </div>
              </div>
            </form>
          )}
        </>
      )}
    </AdminFrame>
  );
}

/** useSearchParams needs a Suspense boundary of its own. */
export function AdminEnforcement() {
  return (
    <Suspense fallback={<AdminLoading title="Enforcement" />}>
      <EnforcementPage />
    </Suspense>
  );
}
