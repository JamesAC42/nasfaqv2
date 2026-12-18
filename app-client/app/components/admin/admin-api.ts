import { apiFetch } from "@/app/lib/api";
import type { MarketStatus } from "@/app/lib/types";

// Typed fetchers for the admin console. The scheduler health endpoints return loosely typed rows
// (numbers as strings, optional arrays), so everything goes through a normalizer that never
// assumes a field exists.

export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

const int = (value: unknown) => Number(toNumber(value) || 0);
const str = (value: unknown) => (value === null || value === undefined || value === "" ? null : String(value));
export const asArray = <T = Record<string, unknown>>(value: unknown): T[] => (Array.isArray(value) ? (value as T[]) : []);

// ── /api/admin/overview ──────────────────────────────────────────────────

export type RoleFlag =
  | "is_admin"
  | "can_manage_assets"
  | "can_create_prediction_markets"
  | "can_approve_prediction_markets"
  | "can_resolve_prediction_markets"
  | "can_void_prediction_markets"
  | "is_bookie";

export type AdminOverviewStats = {
  generated_at: string;
  users: { total: number; signups_24h: number; signups_7d: number; verified: number; roles: Record<RoleFlag | "staff", number> };
  market: { trades_24h: number; active_traders_24h: number; volume_cash_24h: number };
  games: {
    rounds_24h: number;
    rounds_by_game: { key: string; name: string; rounds: number }[];
    card_pulls_24h: number;
    card_pullers_24h: number;
    card_spend_24h: number;
    capsule_pulls_24h: number;
    capsule_pullers_24h: number;
    capsule_spend_24h: number;
  };
  predictions: { trades_24h: number; traders_24h: number; volume_cash_24h: number };
  stuck: { game_sessions: number; pvp_matches: number; blackjack_rounds: number };
};

export const fetchAdminStats = () => apiFetch<AdminOverviewStats>("/api/admin/overview", { cache: "no-store" });

// ── /api/admin/users ─────────────────────────────────────────────────────

export type AdminUser = {
  id: number;
  username: string;
  email_masked: string | null;
  has_email: boolean;
  email_verified: boolean;
  email_verified_at: string | null;
  profile_color: string | null;
  profile_picture_url: string | null;
  created_at: string;
  cash: number | null;
  credit?: number | null;
  last_seen_at: string | null;
  /** Shut out of the card and item exchange (set by an admin). */
  exchange_frozen_at?: string | null;
  exchange_frozen_note?: string | null;
  has_bio?: boolean;
  /** Site-wide suspension in force: read-only until `until` (null: until lifted). */
  suspension?: AdminSuspension | null;
  /** Other accounts that have used the same IP address (only a salted hash is kept; never shown). */
  shared_ip_accounts?: LinkedAccount[];
} & Record<RoleFlag, boolean>;

/** An account tied to another by a shared IP hash (api/src/services/ipHash.js). */
export type LinkedAccount = { id: number; username: string; created_at: string; email_verified: boolean; suspended: boolean };

export type AdminSuspension = { reason: string | null; since: string; until: string | null; permanent: boolean; by: string | null };

export const searchAdminUsers = (q: string, role: string) => {
  const params = new URLSearchParams();
  if (q.trim()) params.set("q", q.trim());
  if (role) params.set("role", role);
  // ip_linking: false while the API has no IP_HASH_SALT (nothing recorded, nothing linked).
  return apiFetch<{ users: AdminUser[]; ip_linking?: boolean }>(`/api/admin/users?${params.toString()}`, { cache: "no-store" });
};

export const patchUserRoles = (userId: number, body: Partial<Record<RoleFlag | "email_verified" | "confirm", boolean>>) =>
  apiFetch<{ user: AdminUser; changed: string[] }>(`/api/admin/users/${userId}/roles`, { method: "PATCH", body: JSON.stringify(body) });

/** Freeze (or unfreeze) a player's exchange access: no listing, bidding, buying or trading. */
export const patchExchangeFreeze = (userId: number, body: { frozen: boolean; note?: string }) =>
  apiFetch<{ user: AdminUser }>(`/api/admin/users/${userId}/exchange`, { method: "PATCH", body: JSON.stringify(body) });

// ── Moderation (api/src/services/moderation.js) ─────────────────────────

export type SuspensionDuration = "24h" | "7d" | "30d" | "permanent";

/** Suspend (read-only, signed out everywhere, off the leaderboards) or reinstate a player. */
export const patchSuspension = (userId: number, body: { suspended: true; duration: SuspensionDuration; reason: string } | { suspended: false; reason?: string }) =>
  apiFetch<{ user: AdminUser; sessions_revoked: number }>(`/api/admin/users/${userId}/suspension`, { method: "PATCH", body: JSON.stringify(body) });

/** Rename to player_<id> and clear the bio and banner. */
export const resetUserProfile = (userId: number, reason?: string) =>
  apiFetch<{ user: AdminUser; before: { username: string }; after: { username: string } }>(`/api/admin/users/${userId}/reset-profile`, {
    method: "POST",
    body: JSON.stringify({ reason: reason?.trim() || undefined }),
  });

// ── /admin/users (api/src/services/adminUsers.js) ───────────────────────

export type DirectoryFilter = "all" | "unverified" | "suspended" | "frozen" | "staff" | "new";
export type DirectorySort = "username" | "joined" | "last_seen" | "cash" | "net_worth";
export type SortDir = "asc" | "desc";
export type DirectoryUser = AdminUser & { net_worth: number | null };
/** `limit`: accounts a page, 50 unless given and 100 at most. */
export type DirectoryQuery = { q: string; filter: DirectoryFilter; sort: DirectorySort; dir: SortDir; page: number; limit?: number };

export type UserDirectory = {
  users: DirectoryUser[];
  total: number;
  page: number;
  limit: number;
  filter: DirectoryFilter;
  sort: DirectorySort;
  dir: SortDir;
  /** How many accounts each filter holds, over all accounts (the search doesn't change these). */
  counts: Record<DirectoryFilter, number>;
  ip_linking?: boolean;
};

export const fetchUserDirectory = ({ q, filter, sort, dir, page, limit }: DirectoryQuery) => {
  const params = new URLSearchParams({ filter, sort, dir, page: String(page) });
  if (limit) params.set("limit", String(limit));
  if (q.trim()) params.set("q", q.trim());
  return apiFetch<UserDirectory>(`/api/admin/users/directory?${params.toString()}`, { cache: "no-store" });
};

/** The account on this exact address, if any. A POST, so the address stays out of URLs and access logs. */
export const findUsersByEmail = (email: string) =>
  apiFetch<{ users: DirectoryUser[] }>("/api/admin/users/find-by-email", { method: "POST", body: JSON.stringify({ email }) });

export type AdminUserDetail = {
  user: DirectoryUser;
  bio: string | null;
  holdings_value: number | null;
  username_changed_at: string | null;
  verification_sent_at: string | null;
  password_reset_sent_at: string | null;
  chat_reports: { open: number; total: number };
  chat_restrictions: ChatRestrictionEntry[];
  v1_link: { v1_username: string; v1_joined_at: string; linked_at: string } | null;
  history: AdminAction[];
  ip_linking?: boolean;
};

export const fetchUserDetail = (userId: number) => apiFetch<AdminUserDetail>(`/api/admin/users/${userId}`, { cache: "no-store" });

/** Same format and name rules as a player's own rename, but no wait. */
export const renameUser = (userId: number, username: string, reason: string) =>
  apiFetch<{ before: string; after: string; changed: boolean }>(`/api/admin/users/${userId}/username`, {
    method: "PATCH",
    body: JSON.stringify({ username, reason: reason.trim() || undefined }),
  });

/** What became of an account email: sent, failed, not_configured (no mail set up here) or skipped. */
export type EmailStatus = "sent" | "failed" | "not_configured" | "skipped";

/** Back to unverified until the player uses the link sent to the new address. Not for admins. */
export const changeUserEmail = (userId: number, email: string, reason: string) =>
  apiFetch<{ verification_email: EmailStatus; notice_email: EmailStatus }>(`/api/admin/users/${userId}/email`, {
    method: "PATCH",
    body: JSON.stringify({ email, reason, confirm: true }),
  });

export const clearUserBio = (userId: number, reason: string) =>
  apiFetch<{ changed: boolean }>(`/api/admin/users/${userId}/clear-bio`, { method: "POST", body: JSON.stringify({ reason: reason.trim() || undefined }) });

export const signOutUser = (userId: number, reason: string) =>
  apiFetch<{ sessions_revoked: number }>(`/api/admin/users/${userId}/sign-out`, { method: "POST", body: JSON.stringify({ reason: reason.trim() || undefined }) });

export const sendVerificationEmail = (userId: number) => apiFetch<{ status: EmailStatus }>(`/api/admin/users/${userId}/verification-email`, { method: "POST", body: "{}" });

export const sendPasswordResetEmail = (userId: number) => apiFetch<{ status: EmailStatus }>(`/api/admin/users/${userId}/password-reset-email`, { method: "POST", body: "{}" });

export type AdminAction = {
  id: number;
  actor: { id: number; username: string | null } | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  target_label: string | null;
  reason: string | null;
  details: Record<string, unknown>;
  created_at: string;
};

export const fetchAdminActions = (limit = 50) => apiFetch<{ actions: AdminAction[] }>(`/api/admin/moderation/actions?limit=${limit}`, { cache: "no-store" });

export type ChatReportStatus = "open" | "resolved" | "dismissed";

export type ChatReport = {
  id: number;
  reason: string;
  details: string | null;
  status: ChatReportStatus;
  created_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  reporter: { id: number; username: string };
  /** Open reports on the same message (this one included while it's open). */
  open_reports: number;
  message: {
    id: number;
    body: string;
    status: "active" | "deleted" | "moderated";
    created_at: string;
    channel_key: string;
    channel_name: string;
    author: { id: number; username: string };
  };
};

export const fetchChatReports = (status: ChatReportStatus) =>
  apiFetch<{ reports: ChatReport[]; open_count: number }>(`/api/chat/reports?status=${status}`, { cache: "no-store" });

export const setChatReportStatus = (id: number, status: ChatReportStatus) =>
  apiFetch<{ report: { id: number; status: ChatReportStatus } }>(`/api/chat/reports/${id}/status`, { method: "POST", body: JSON.stringify({ status }) });

export type ChatRestrictionEntry = {
  id: number;
  action_type: "mute" | "ban";
  reason: string | null;
  expires_at: string | null;
  created_at: string;
  created_by: string | null;
  user: { id: number; username: string };
  channel_key: string | null;
  channel_name: string | null;
};

export const fetchActiveChatRestrictions = () => apiFetch<{ actions: ChatRestrictionEntry[] }>("/api/chat/moderation/active", { cache: "no-store" });

/** The banner under every page's header: post one (replacing any other) or clear it. */
// ── /api/admin/announcements: the popups (the banner is just below) ──────

export type PopupAudience = "everyone" | "signed_in" | "signed_out";

export type AdminAnnouncement = {
  id: number;
  title: string;
  body: string;
  button_label: string | null;
  button_link: string | null;
  audience: PopupAudience;
  hide_from_v1_linked: boolean;
  starts_at: string;
  ends_at: string | null;
  retired_at: string | null;
  status: "live" | "scheduled" | "ended" | "retired";
  /** Signed-in players only: signed-out visitors' dismissals stay in their browsers. */
  dismissed_count: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

/** A blank or null start means now and a null end means no end. A time left out of an edit doesn't change. */
export type AnnouncementDraft = {
  title: string;
  body: string;
  button_label: string;
  button_link: string;
  audience: PopupAudience;
  hide_from_v1_linked: boolean;
  starts_at?: string | null;
  ends_at?: string | null;
};

type OneAnnouncement = { announcement: AdminAnnouncement };

export const fetchAnnouncements = () => apiFetch<{ announcements: AdminAnnouncement[] }>("/api/admin/announcements", { cache: "no-store" });
export const createAnnouncement = (body: AnnouncementDraft) => apiFetch<OneAnnouncement>("/api/admin/announcements", { method: "POST", body: JSON.stringify(body) });
export const updateAnnouncement = (id: number, body: AnnouncementDraft) => apiFetch<OneAnnouncement>(`/api/admin/announcements/${id}`, { method: "PATCH", body: JSON.stringify(body) });
export const retireAnnouncement = (id: number) => apiFetch<OneAnnouncement>(`/api/admin/announcements/${id}/retire`, { method: "POST", body: "{}" });
export const restoreAnnouncement = (id: number) => apiFetch<OneAnnouncement>(`/api/admin/announcements/${id}/restore`, { method: "POST", body: "{}" });
export const deleteAnnouncement = (id: number) => apiFetch<{ id: number }>(`/api/admin/announcements/${id}`, { method: "DELETE" });

export const postAnnouncement = (body: { text: string; tone: "info" | "warning"; link?: string; expires_in_hours?: number | null }) =>
  apiFetch<{ site: unknown }>("/internal/site/announcement", { method: "POST", body: JSON.stringify(body) });
export const clearAnnouncement = () => apiFetch<{ site: unknown }>("/internal/site/announcement", { method: "DELETE" });

// ── Market status + scheduler health ─────────────────────────────────────

export const fetchMarketStatus = () => apiFetch<Partial<MarketStatus>>("/api/market/status", { cache: "no-store" });

/** Pause trading by hand (message shown to players) and bring it back. */
export const closeTrading = (message: string) =>
  apiFetch<{ status: Partial<MarketStatus> }>("/internal/market/close", { method: "POST", body: JSON.stringify({ message }) });
export const reopenTrading = () => apiFetch<{ status: Partial<MarketStatus> }>("/internal/market/open", { method: "POST", body: JSON.stringify({}) });

/** A report from the "Report a bug" button (api/src/services/bugReports.js). */
export type BugReport = {
  id: number;
  user_id: number | null;
  username: string | null;
  message: string;
  page_path: string | null;
  user_agent: string | null;
  release_version: string | null;
  status: "open" | "resolved";
  created_at: string;
  resolved_at: string | null;
};

export const fetchBugReports = (status: "open" | "resolved") =>
  apiFetch<{ reports: BugReport[]; open_count: number }>(`/internal/site/bug-reports?status=${status}`);

export const setBugReportResolved = (id: number, resolved: boolean) =>
  apiFetch<{ report: BugReport }>(`/internal/site/bug-reports/${id}/resolve`, { method: "POST", body: JSON.stringify({ resolved }) });

/** Maintenance by hand: pause (with a message for players) or reopen new games site-wide. */
export const setSiteMaintenance = (on: boolean, message = "") =>
  apiFetch<{ site: unknown }>("/internal/site/maintenance", { method: "POST", body: JSON.stringify({ on, message }) });

export type AdjustmentHealth = {
  next_scheduled_at: string | null;
  last_applied_at: string | null;
  scheduled_count: number;
  overdue_scheduled_count: number;
  stuck_scheduled_count: number;
  applied_24h_count: number;
  skipped_24h_count: number;
  open_session_count: number;
  scheduler_lock_held: boolean;
  scheduler_interval_ms: number;
  scheduler_enabled: boolean;
  scheduler_status: string;
};

export function normalizeAdjustmentHealth(row: Record<string, unknown> | null | undefined): AdjustmentHealth {
  const r = row ?? {};
  return {
    next_scheduled_at: str(r.next_scheduled_at),
    last_applied_at: str(r.last_applied_at),
    scheduled_count: int(r.scheduled_count),
    overdue_scheduled_count: int(r.overdue_scheduled_count),
    stuck_scheduled_count: int(r.stuck_scheduled_count),
    applied_24h_count: int(r.applied_24h_count),
    skipped_24h_count: int(r.skipped_24h_count),
    open_session_count: int(r.open_session_count),
    scheduler_lock_held: Boolean(r.scheduler_lock_held),
    scheduler_interval_ms: int(r.scheduler_interval_ms),
    scheduler_enabled: Boolean(r.scheduler_enabled),
    scheduler_status: str(r.scheduler_status) || "unknown",
  };
}

export type LiveOrderBatch = {
  id: number;
  status: string;
  started_at: string | null;
  completed_at: string | null;
  orders_attempted: number;
  orders_filled: number;
  orders_rejected: number;
  error_text: string | null;
};

export type LiveOrderHealth = {
  generated_at: string | null;
  scheduler_enabled: boolean;
  scheduler_status: string;
  scheduler_interval_ms: number;
  batch_limit: number;
  health: {
    next_execute_after: string | null;
    oldest_pending_at: string | null;
    pending_count: number;
    due_pending_count: number;
    overdue_pending_count: number;
    rejected_24h_count: number;
    filled_24h_count: number;
  };
  recent_batches: LiveOrderBatch[];
};

export function normalizeLiveOrderHealth(row: Record<string, unknown> | null | undefined): LiveOrderHealth {
  const r = row ?? {};
  const health = (r.health && typeof r.health === "object" ? r.health : {}) as Record<string, unknown>;
  return {
    generated_at: str(r.generated_at),
    scheduler_enabled: Boolean(r.scheduler_enabled),
    scheduler_status: str(r.scheduler_status) || "unknown",
    scheduler_interval_ms: int(r.scheduler_interval_ms),
    batch_limit: int(r.batch_limit),
    health: {
      next_execute_after: str(health.next_execute_after),
      oldest_pending_at: str(health.oldest_pending_at),
      pending_count: int(health.pending_count),
      due_pending_count: int(health.due_pending_count),
      overdue_pending_count: int(health.overdue_pending_count),
      rejected_24h_count: int(health.rejected_24h_count),
      filled_24h_count: int(health.filled_24h_count),
    },
    recent_batches: asArray(r.recent_batches).map((batch) => ({
      id: int(batch.id),
      status: String(batch.status || ""),
      started_at: str(batch.started_at),
      completed_at: str(batch.completed_at),
      orders_attempted: int(batch.orders_attempted),
      orders_filled: int(batch.orders_filled),
      orders_rejected: int(batch.orders_rejected),
      error_text: str(batch.error_text),
    })),
  };
}

export const fetchAdjustmentHealth = async () =>
  normalizeAdjustmentHealth(await apiFetch<Record<string, unknown>>("/api/market/adjustments/admin/health", { cache: "no-store" }));

export const fetchLiveOrderHealth = async (batchLimit = 8) =>
  normalizeLiveOrderHealth(await apiFetch<Record<string, unknown>>(`/api/market/live-orders/admin/health?batch_limit=${batchLimit}`, { cache: "no-store" }));

// ── /api/admin/schedulers ───────────────────────────────────────────────

/** One scheduler's heartbeat; `problem` is what the watchdog (and its Discord alert) makes of it. */
export type SchedulerBeat = {
  name: string;
  label: string;
  scheduler_status: string;
  scheduler_enabled: boolean;
  scheduler_interval_ms: number | null;
  scheduler_last_seen_at: string | null;
  scheduler_last_success_at: string | null;
  scheduler_error_code: string | null;
  problem: "missing" | "gone" | "stalled" | "failing" | null;
  problem_detail: string | null;
  consecutive_failures: number;
  retry_at: string | null;
};

/** Browser push (api/src/services/webPush.js): configured means the WEB_PUSH_* keys are set. */
export type PushGroupCounts = { market: number; bets: number; social: number; exchange: number };
export type PushStatus = { configured: boolean; players: number; devices: number; checkin_reminder_players: number; group_players: PushGroupCounts };
export type SchedulerHealth = { generated_at: string | null; alerts_configured: boolean; schedulers: SchedulerBeat[]; push: PushStatus | null };

export function normalizeSchedulerHealth(row: Record<string, unknown> | null | undefined): SchedulerHealth {
  const r = row ?? {};
  const problems = new Set(["missing", "gone", "stalled", "failing"]);
  return {
    generated_at: str(r.generated_at),
    alerts_configured: Boolean(r.alerts_configured),
    schedulers: asArray(r.schedulers).map((beat) => ({
      name: String(beat.name || ""),
      label: String(beat.label || beat.name || ""),
      scheduler_status: str(beat.scheduler_status) || "unknown",
      scheduler_enabled: Boolean(beat.scheduler_enabled),
      scheduler_interval_ms: toNumber(beat.scheduler_interval_ms),
      scheduler_last_seen_at: str(beat.scheduler_last_seen_at),
      scheduler_last_success_at: str(beat.scheduler_last_success_at),
      scheduler_error_code: str(beat.scheduler_error_code),
      problem: problems.has(String(beat.problem)) ? (beat.problem as SchedulerBeat["problem"]) : null,
      problem_detail: str(beat.problem_detail),
      consecutive_failures: int(beat.consecutive_failures),
      retry_at: str(beat.retry_at),
    })),
    push: r.push && typeof r.push === "object"
      ? (() => {
          const push = r.push as Record<string, unknown>;
          const groups = (push.group_players && typeof push.group_players === "object" ? push.group_players : {}) as Record<string, unknown>;
          return {
            configured: Boolean(push.configured),
            players: int(push.players),
            devices: int(push.devices),
            checkin_reminder_players: int(push.checkin_reminder_players),
            group_players: { market: int(groups.market), bets: int(groups.bets), social: int(groups.social), exchange: int(groups.exchange) },
          };
        })()
      : null,
  };
}

export const fetchSchedulerHealth = async () => normalizeSchedulerHealth(await apiFetch<Record<string, unknown>>("/api/admin/schedulers", { cache: "no-store" }));

// ── /api/admin/exchange-review ─────────────────────────────────────────

/** same_ip (funnel accounts): has used the same IP address as the hub. */
export type ReviewParty = { id: number; username: string; age_days: number; same_ip?: boolean };
/** Two accounts that keep trading with each other (sales and trades, any price). */
export type ReviewPair = { a: ReviewParty; b: ReviewParty; transfers: number; last_at: string; same_ip?: boolean };
/** Accounts tied together by shared IP hashes, one of them used within the window. */
export type IpCluster = { accounts: LinkedAccount[]; last_at: string };
/** One account dealing with several new ones. */
export type ReviewFunnel = { hub: ReviewParty; accounts: ReviewParty[]; transfers: number; last_at: string };
export type ReviewFlag = {
  type: "sale" | "trade";
  id: number;
  at: string;
  from: ReviewParty;
  to: ReviewParty;
  summary: string;
  paid: number;
  worth: number;
  ratio: number | null;
  favours: "from" | "to";
  pair_flags: number;
  /** The two accounts have used the same IP address. */
  same_ip?: boolean;
};
export type ExchangeReview = {
  window_days: number;
  new_account_days: number;
  ratio: number;
  pair_min?: number;
  funnel_min?: number;
  flags: ReviewFlag[];
  pairs?: ReviewPair[];
  funnels?: ReviewFunnel[];
  ip_linking?: boolean;
  ip_clusters?: IpCluster[];
};

export const fetchExchangeReview = (days: number) => apiFetch<ExchangeReview>(`/api/admin/exchange-review?days=${days}`, { cache: "no-store" });

// ── /api/admin/alt-watch ───────────────────────────────────────────────

/** The kinds of evidence that tie two accounts together (api/src/services/altWatch.js). */
export type AltKind = "credit" | "handoff" | "orders" | "sessions" | "place" | "lookalike";
export const ALT_KINDS: AltKind[] = ["credit", "handoff", "orders", "sessions", "place", "lookalike"];

export type AltAccount = {
  id: number;
  username: string;
  created_at: string;
  email_verified: boolean;
  suspended: boolean;
  exchange_frozen: boolean;
  last_seen_at: string | null;
};

/** Credit from one side mode: how many times, and how much. */
export type AltCreditPart = { n: number; amount: number };

/** Evidence details per kind. `value` is the value it moved (credit and handoff only; 0 otherwise). */
export type AltEvidence = {
  /** Shared an IP address and/or a device id. */
  place: { value: number; ip: boolean; device: boolean };
  /** Same stock and side within orderGapSeconds, away from ticks. ratio (0-1) = together / the quieter account's orders. */
  orders: { value: number; together: number; stocks: number; ratio: number; median_gap_s: number; strong: boolean };
  /** `from` sold and `to` bought about as many straight after. seller_share (0-1) = share of from's sales that went to `to`. */
  handoff: { value: number; directions: { from: number; to: number; times: number; shares: number; seller_share: number }[] };
  /** Signed in within sessionGapSeconds of each other. */
  sessions: { value: number; times: number; median_gap_s: number };
  /** Same username stem / same inbox name at the same domain / a rare email domain. */
  lookalike: { value: number; name: boolean; inbox: boolean; domain: boolean; minutes_apart: number };
  /** Credit between them. `to` is the account that ended up ahead (null when it came out even). pools: opposite bets, amount = matched stake. */
  credit: {
    value: number;
    to: number | null;
    sources: { sales?: AltCreditPart; trades?: AltCreditPart; duels?: AltCreditPart & { forfeits: number }; pools?: AltCreditPart };
  };
};

/** Two accounts (ids) and everything tying them together. */
export type AltLink = { a: number; b: number; kinds: AltKind[]; evidence: Partial<AltEvidence> };

export type AltEntry = {
  accounts: AltAccount[];
  links: AltLink[];
  value_moved: { credit: number; handoff_shares: number; handoff_value: number; total: number };
  /** What the accounts hold together, at least holdingPct of a stock's max, biggest first. Percents (0-100). */
  holdings: { symbol: string; pct_of_max: number; stock_pct_full: number }[];
};

/** One kind of evidence only. */
export type AltLead = AltEntry & { kind: AltKind };

export type AltWatchRules = {
  orderGapSeconds: number;
  tickQuietMinutes: number;
  ordersMin: number;
  ordersRatio: number;
  handoffMin: number;
  handoffSellerShare: number;
  sessionGapSeconds: number;
  sessionMin: number;
  creditAmount: number;
  holdingPct: number;
  fullPct: number;
  [rule: string]: number;
};

export type AltWatch = {
  days: number;
  generated_at: string;
  /** False when IP hashing is off in this environment (no IP_HASH_SALT). */
  ip_linking: boolean;
  /** False while device ids are off (the default: DEVICE_COOKIE isn't on). Then no device id is read, even stored ones. */
  device_linking: boolean;
  /** Accounts with any IP hash recorded. */
  ip_accounts: number;
  /** Accounts with any device id recorded; null while device linking is off. */
  device_accounts: number | null;
  rules: AltWatchRules;
  /** Tied by two or more different kinds of evidence, ranked best first. */
  groups: AltEntry[];
  leads: AltLead[];
};

export const fetchAltWatch = (days: number) => apiFetch<AltWatch>(`/api/admin/alt-watch?days=${days}`, { cache: "no-store" });

// ── /api/admin/enforcement (api/src/services/altEnforcement.js) ─────────

/** Alt watch's kinds of evidence, plus an invite between two accounts on the list. */
export type EnforcementKind = AltKind | "referral";
export const ENFORCEMENT_KINDS: EnforcementKind[] = [...ALT_KINDS, "referral"];

export type ReferralStatus = "pending" | "paid" | "refused" | "expired";

export type EnforcementAccount = {
  id: number;
  username: string;
  created_at: string;
  email_verified: boolean;
  is_admin: boolean;
  /** Can't be acted on from here: an admin, or the admin looking. */
  blocked: "admin" | "self" | null;
  suspension: { reason: string | null; since: string; until: string | null; permanent: boolean } | null;
  last_seen_at: string | null;
  cash: number;
  /** Cash set aside for queued buy orders. */
  held_cash: number;
  credit: number;
  shares: number;
  holdings_value: number;
  stocks: number;
  /** Each stock it holds. */
  holdings?: { asset_id: number; quantity: number }[];
  pending_orders: number;
  /** Who invited this account, if anyone. `in_case`: the inviter is on the list too. */
  referred_by: { id: number; username: string; in_case: boolean; status: ReferralStatus; reason: string | null } | null;
  /** Invites this account was paid for. */
  referrals_paid: number;
};

export type EnforcementStock = {
  asset_id: number;
  symbol: string;
  display_name: string;
  trading_state: string;
  /** Shares the accounts on the list hold, and how many of them hold it. */
  case_shares: number;
  holders: number;
  max_supply: number;
  held_by_players: number;
  held_by_others: number;
  /** Percents (0-100). */
  pct_of_max: number | null;
  pct_of_held: number | null;
  price: number;
  value: number;
  /** Shares anyone can buy now, and right after the release lands. */
  for_sale_now: number;
  for_sale_after: number;
};

export type ReferralEvidence = { from: number; to: number; status: ReferralStatus; reason: string | null; paid_to_inviter: boolean };

export type EnforcementLink = { a: number; b: number; kinds: EnforcementKind[]; evidence: Partial<AltEvidence> & { referral?: ReferralEvidence } };

export type EnforcementCase = {
  generated_at: string;
  /** Days of evidence read (Alt watch's links). */
  evidence_days: number;
  /** Alt watch's thresholds, which the evidence wording quotes. */
  rules?: AltWatchRules;
  /** "BAN <n>" for every account in the case; the page works out its own for the accounts ticked. */
  confirm_phrase: string;
  /** When shares taken back go on sale: the next tick while the supply hold is on, else at once. */
  hold: { on: boolean; release_at: string };
  /** What was pasted that matched no account. */
  not_found: string[];
  accounts: EnforcementAccount[];
  totals: {
    accounts: number;
    actionable: number;
    blocked: number;
    already_suspended: number;
    shares: number;
    holdings_value: number;
    /** Percent (0-100) of every share players hold. */
    pct_of_player_held: number;
    pending_orders: number;
    held_cash: number;
    stocks: number;
  };
  /** Every stock the list holds, biggest share of max first. */
  stocks: EnforcementStock[];
  links: EnforcementLink[];
  /** The evidence read failed (the links are empty); everything else is there. */
  links_error: null | "timeout" | "unavailable";
};

/** Usernames, "#123" or "123" (up to 100), or account ids. Read-only; a POST keeps names out of URLs and logs. */
export const fetchEnforcementCase = (body: { accounts: string[] } | { user_ids: number[] }) =>
  apiFetch<EnforcementCase>("/api/admin/enforcement/case", { method: "POST", body: JSON.stringify(body), cache: "no-store" });

export type EnforcementResult = {
  action_id: number | null;
  /** Everything was already done: nothing changed. */
  noop: boolean;
  suspended: number;
  already_suspended: number;
  sessions_revoked: number;
  orders_cancelled: number;
  cash_released: number;
  shares_released: number;
  release_at: string | null;
  stocks: { symbol: string; shares: number; for_sale_after: number }[];
  /** Missing when nothing was left to do. */
  accounts?: { id: number; username: string }[];
  /** The bans and shares went through, but cancelling orders queued while it ran failed (an error code). */
  straggler_error?: string;
};

/**
 * Bans every account permanently, signs them out, cancels their queued orders and (with
 * release_shares) takes all their shares back for the market. `confirm` must be "BAN <count>" and
 * `expect_shares` the shares shown for these accounts, or the API refuses (case_changed).
 */
export const executeEnforcement = (body: { user_ids: number[]; reason: string; confirm: string; release_shares: boolean; expect_shares: number }) =>
  apiFetch<EnforcementResult>("/api/admin/enforcement/execute", { method: "POST", body: JSON.stringify(body) });

// ── /api/admin/analytics ─────────────────────────────────────────────────

export type AnalyticsSite = "v2" | "v1";
export type AnalyticsTotals = { visitors: number; visits: number; pageviews: number; bounces: number; total_time_sec: number };
/** `at` is a New York day ("2026-10-31") or hour ("2026-10-31 13"). */
export type AnalyticsPoint = { at: string; visitors: number; pageviews: number };
export type AnalyticsRow = { label: string; count: number };

export type SiteAnalytics = {
  site: AnalyticsSite;
  host: string;
  from: string;
  to: string;
  unit: "hour" | "day";
  time_zone: string;
  generated_at: string;
  totals: AnalyticsTotals;
  previous: AnalyticsTotals;
  series: AnalyticsPoint[];
  pages: AnalyticsRow[];
  referrers: AnalyticsRow[];
  countries: AnalyticsRow[];
  campaigns: AnalyticsRow[];
  /** Visitors who followed a link on v1. Only for v2. */
  from_v1: AnalyticsTotals | null;
};

export const fetchSiteAnalytics = (site: AnalyticsSite, from: string, to: string) =>
  apiFetch<SiteAnalytics>(`/api/admin/analytics?site=${site}&from=${from}&to=${to}`, { cache: "no-store" });

// ── /api/admin/player-analytics (our own tables, api/src/services/playerAnalytics.js) ──

export type PlayerTotals = {
  signups: number;
  verified: number;
  first_orders: number;
  first_fills: number;
  /** Players signed in on any day of the range. */
  active: number;
  /** Signed-out visitors, one per browser per day, summed over the range. */
  visitors: number;
  pageviews: number;
  /** Sign-ups through someone's referral link. */
  referred: number;
  /** Sign-ups with a plain source tag (?ref=v1-email). */
  tagged: number;
  /** Sign-ups with neither a referral nor a source tag. */
  neither: number;
};

export type PlayerPoint = {
  at: string;
  signups: number;
  verified: number;
  active: number;
  weekly_active: number;
  first_orders: number;
  visitors: number;
  pageviews: number;
};

export type RetentionRow = { day: string; age_days: number; signups: number; day1: number; week1: number; month1: number; recent: number; traded: number };

export type ReferralOutcome = {
  id: number;
  at: string;
  via: string;
  referrer: string;
  referee: string;
  status: "pending" | "paid" | "refused" | "expired";
  reason: string | null;
  sharer_status: "waiting" | "paid" | "refused" | null;
  sharer_reason: string | null;
};

export type PlayerAnalytics = {
  from: string;
  to: string;
  today: string;
  time_zone: string;
  totals: PlayerTotals;
  previous: PlayerTotals;
  now: { active_today: number; active_7d: number; active_30d: number; visitors_today: number };
  series: PlayerPoint[];
  retention: RetentionRow[];
  sources: {
    tags: { label: string; visitors: number; signups: number; verified: number; traded: number }[];
    referrals: { label: string; signups: number; paid: number; pending: number; not_paid: number; traded: number }[];
  };
  referrals: {
    top: { username: string; signups: number; paid: number; sharer_paid: number }[];
    reasons: { side: string; label: string; count: number }[];
    paid_out: { cash: number; credit: number };
    recent: ReferralOutcome[];
  };
  activity: {
    games: { key: string; label: string; events: number; players: number }[];
    stocks: { symbol: string; name: string; fills: number; players: number; shares: number; sells: number }[];
  };
  visitors: { pages: (AnalyticsRow & { visitors: number })[]; referrers: AnalyticsRow[] };
  visits_kept_days: number;
};

export const fetchPlayerAnalytics = (from: string, to: string) => apiFetch<PlayerAnalytics>(`/api/admin/player-analytics?from=${from}&to=${to}`, { cache: "no-store" });

// ── /api/admin/v1-links ──────────────────────────────────────────────────

export type V1LinkRow = {
  user_id: number;
  username: string;
  v1_username: string;
  v1_joined_at: string;
  peak_net_worth: number | null;
  rank: number | null;
  linked_at: string;
};

export type V1LinkSummary = {
  eligible_accounts: number;
  joined_before: string;
  linked: number;
  active_7d: number;
  players_started: number;
  in_progress: number;
  by_day: { day: string; linked: number }[];
  /** Players who tried and haven't linked, by why their last try stopped. */
  not_finished: { reason: string; players: number }[];
  recent: V1LinkRow[];
};

export const fetchV1Links = (search = "") =>
  apiFetch<V1LinkSummary>(`/api/admin/v1-links?q=${encodeURIComponent(search)}`, { cache: "no-store" });

export const undoV1Link = (userId: number, reason: string) =>
  apiFetch<{ username: string; v1_username: string }>(`/api/admin/v1-links/${userId}`, { method: "DELETE", body: JSON.stringify({ reason }) });

// ── /api/admin/holonews/front-page ───────────────────────────────────────

/** A story pinned to the top of the home page. `status` "draft" ones stay pinned but aren't shown. */
export type FrontPagePin = {
  article_id: number;
  article_slug: string;
  headline: string;
  is_news: boolean;
  status: string;
  thumbnail_url: string | null;
  published_at: string | null;
  position: number;
  pinned_at: string | null;
  pinned_by: string | null;
};

export type FrontPagePins = { pins: FrontPagePin[]; limit: number };

function normalizeFrontPagePins(raw: unknown): FrontPagePins {
  const value = (raw ?? {}) as Record<string, unknown>;
  return {
    limit: int(value.limit) || 6,
    pins: asArray(value.pins).map((pin) => ({
      article_id: int(pin.article_id),
      article_slug: String(pin.article_slug ?? ""),
      headline: String(pin.headline ?? ""),
      is_news: Boolean(pin.is_news),
      status: String(pin.status ?? "published"),
      thumbnail_url: str(pin.thumbnail_url),
      published_at: str(pin.published_at),
      position: int(pin.position),
      pinned_at: str(pin.pinned_at),
      pinned_by: str(pin.pinned_by),
    })),
  };
}

export const fetchFrontPagePins = async () => normalizeFrontPagePins(await apiFetch("/api/admin/holonews/front-page", { cache: "no-store" }));

/** Replaces the pins with these stories, in this order; [] unpins everything. */
export const saveFrontPagePins = async (slugs: string[]) => normalizeFrontPagePins(await apiFetch("/api/admin/holonews/front-page", { method: "PUT", body: JSON.stringify({ slugs }) }));

export function schedulerLabel(health: { scheduler_status: string } | null | undefined) {
  const labels: Record<string, string> = { running: "Running", off: "Off", stale: "Not reporting", unknown: "Unknown", error: "Error", stalled: "Stalled" };
  return health ? labels[health.scheduler_status] || "Unknown" : "—";
}
