"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import {
  ALT_KINDS,
  fetchAltWatch,
  type AltAccount,
  type AltEntry,
  type AltKind,
  type AltLink,
  type AltWatch,
  type AltWatchRules,
} from "@/app/components/admin/admin-api";
import { AdminFrame, AdminGate, AdminLoading, useAdminAccess, useNow } from "@/app/components/admin/admin-frame";
import { Notice, Section, adminErrorText, adminUi as ui, ago, fmtCash, fmtCount } from "@/app/components/admin/admin-ui";
import styles from "@/app/components/admin/admin-alt-watch.module.scss";

const WINDOWS = [7, 14, 30, 60];

export const KIND_LABEL: Record<AltKind, string> = {
  credit: "Credit between them",
  handoff: "Hand-offs",
  orders: "Orders together",
  sessions: "Sign-ins together",
  place: "Same place",
  lookalike: "Look-alike name or email",
};

/** A lead's heading names its one kind. A place lead is always a shared device: a shared IP alone isn't listed. */
const LEAD_LABEL: Record<AltKind, string> = { ...KIND_LABEL, place: "Same device", lookalike: "Look-alike names or emails" };

/** The API's numbers, for the explainer until the first answer arrives (and for Enforcement, whose API sends none). */
export const DEFAULT_RULES: AltWatchRules = {
  orderGapSeconds: 120,
  tickQuietMinutes: 10,
  ordersMin: 5,
  ordersRatio: 0.3,
  handoffMin: 2,
  handoffSellerShare: 0.3,
  sessionGapSeconds: 300,
  sessionMin: 3,
  creditAmount: 5000,
  holdingPct: 5,
  fullPct: 80,
};

// ── Wording ─────────────────────────────────────────────────────────────────

export const plural = (n: number, one: string, many = `${one}s`) => `${fmtCount(n)} ${Math.round(n) === 1 ? one : many}`;
/** A 0-1 share as a whole percent. */
const share = (fraction: number) => `${Math.round(fraction * 100)}%`;
/** A percent that's already 0-100, to one decimal place at most. */
const percent = (value: number) => `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })}%`;
const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** "40 seconds", "2 minutes". */
function seconds(value: number) {
  const s = Math.max(0, Math.round(value));
  return s < 60 ? plural(s, "second") : plural(Math.round(s / 60), "minute");
}

/** A typical (median) gap: "about 40 seconds apart". */
const apart = (value: number) => (Math.round(value) < 1 ? "in the same second" : `about ${seconds(value)} apart`);

/** How far apart two accounts signed up: minutes under an hour, hours under a day, then days. */
function signedUpApart(minutes: number) {
  if (minutes < 1) return "signed up within a minute of each other";
  if (minutes < 60) return `signed up ${plural(minutes, "minute")} apart`;
  if (minutes < 1440) return `signed up ${plural(minutes / 60, "hour")} apart`;
  return `signed up ${plural(minutes / 1440, "day")} apart`;
}

type Line = { kind: AltKind; text: string; detail?: string };

/**
 * One short sentence per kind of evidence (one per direction for hand-offs), with usernames, never ids.
 * Kinds it doesn't know (Enforcement's invites) are left to the caller.
 */
export function linkLines(link: { kinds: readonly string[]; evidence: AltLink["evidence"] }, nameOf: (id: number) => string, rules: AltWatchRules): Line[] {
  const { evidence } = link;
  const lines: Line[] = [];
  for (const kind of link.kinds) {
    if (kind === "place" && evidence.place) {
      const { ip, device } = evidence.place;
      lines.push({ kind, text: ip && device ? "Same IP and device" : device ? "Same device" : "Same IP" });
    } else if (kind === "orders" && evidence.orders) {
      const o = evidence.orders;
      lines.push({
        kind,
        text: `Ordered the same stock within ${seconds(rules.orderGapSeconds)} of each other ${plural(o.together, "time")}, on ${plural(o.stocks, "stock")} (${share(o.ratio)} of the quieter account’s orders), ${apart(o.median_gap_s)}`,
      });
    } else if (kind === "handoff" && evidence.handoff) {
      for (const d of evidence.handoff.directions) {
        lines.push({
          kind,
          text: `${nameOf(d.from)} sold, ${nameOf(d.to)} bought about the same amount right after: ${plural(d.times, "time")}, ${plural(d.shares, "share")} (${share(d.seller_share)} of ${nameOf(d.from)}’s sales)`,
        });
      }
    } else if (kind === "sessions" && evidence.sessions) {
      const s = evidence.sessions;
      lines.push({ kind, text: `Signed in within ${seconds(rules.sessionGapSeconds)} of each other ${plural(s.times, "time")}, ${apart(s.median_gap_s)}` });
    } else if (kind === "lookalike" && evidence.lookalike) {
      const l = evidence.lookalike;
      const parts = [l.name ? "look-alike username" : null, l.inbox ? "same inbox name at the same domain" : null, l.domain ? "same uncommon email domain" : null];
      lines.push({ kind, text: capitalize([...parts.filter((part): part is string => Boolean(part)), signedUpApart(l.minutes_apart)].join(", ")) });
    } else if (kind === "credit" && evidence.credit) {
      const c = evidence.credit;
      const { sales, trades, duels, pools } = c.sources;
      const parts = [
        sales ? `${plural(sales.n, "card sale")} (${fmtCount(sales.amount)})` : null,
        trades ? `${plural(trades.n, "direct trade")} (${fmtCount(trades.amount)})` : null,
        duels ? `${plural(duels.n, "duel")}${duels.forfeits ? `, ${fmtCount(duels.forfeits)} forfeited` : ""}` : null,
        pools ? `${plural(pools.n, "pool")} on opposite sides (${fmtCount(pools.amount)} matched)` : null,
      ].filter((part): part is string => Boolean(part));
      if (c.value > 0) {
        const head = c.to !== null ? `${fmtCount(c.value)} Credit to ${nameOf(c.to)}` : `${fmtCount(c.value)} Credit, about even both ways`;
        lines.push({ kind, text: head, detail: parts.join(" · ") || undefined });
      } else {
        // Only opposite pool bets: they show intent, but the pool decides who wins, so no value moved.
        lines.push({ kind, text: capitalize(parts.join(" · ") || "Credit between them") });
      }
    }
  }
  return lines;
}

// ── Pieces ──────────────────────────────────────────────────────────────────

function Account({ account, now }: { account: AltAccount; now: number }) {
  const age = Math.max(0, Math.floor((now - Date.parse(account.created_at)) / 86_400_000));
  return (
    <li className={styles.account}>
      <Link href={`/admin/users/${account.id}`}>{account.username}</Link>
      <small data-new={age < 14 || undefined}>{fmtCount(age)}d old</small>
      {!account.email_verified ? (
        <span className={ui.pill} data-tone="dim">
          Unverified
        </span>
      ) : null}
      {account.suspended ? (
        <span className={ui.pill} data-tone="warn">
          Suspended
        </span>
      ) : null}
      {account.exchange_frozen ? (
        <span className={ui.pill} data-tone="blue">
          Exchange frozen
        </span>
      ) : null}
      <small>{account.last_seen_at ? `seen ${ago(account.last_seen_at, now)} ago` : "not seen"}</small>
    </li>
  );
}

function EntryCard({ entry, lead, rules, now }: { entry: AltEntry; lead?: AltKind; rules: AltWatchRules; now: number }) {
  const names = new Map(entry.accounts.map((account) => [account.id, account.username]));
  const nameOf = (id: number) => names.get(id) ?? `#${id}`;
  const kinds = ALT_KINDS.filter((kind) => entry.links.some((link) => link.kinds.includes(kind)));
  const value = entry.value_moved;
  const moved = [
    value.credit > 0 ? `${fmtCount(value.credit)} Credit` : null,
    value.handoff_shares > 0 ? `${plural(value.handoff_shares, "share")} handed off, about ${fmtCash(value.handoff_value)}` : null,
  ].filter((part): part is string => Boolean(part));

  return (
    <li className={styles.entry}>
      <p className={styles.kinds}>
        {lead ? (
          <span className={ui.pill} data-tone="warn">
            {LEAD_LABEL[lead]}
          </span>
        ) : (
          kinds.map((kind) => (
            <span key={kind} className={ui.pill} data-tone="blue">
              {KIND_LABEL[kind]}
            </span>
          ))
        )}
        {entry.accounts.length ? (
          <Link className={styles.review} href={`/admin/enforcement?ids=${entry.accounts.map((account) => account.id).join(",")}`}>
            Review in Enforcement →
          </Link>
        ) : null}
      </p>
      <ul className={styles.accounts}>
        {entry.accounts.map((account) => (
          <Account key={account.id} account={account} now={now} />
        ))}
      </ul>
      {moved.length || entry.holdings.length ? (
        <dl className={styles.facts}>
          {moved.length ? (
            <>
              <dt>Value moved</dt>
              <dd>{moved.join(" · ")}</dd>
            </>
          ) : null}
          {entry.holdings.length ? (
            <>
              <dt>Hold together</dt>
              <dd className={styles.holdings}>
                {entry.holdings.map((holding) => (
                  <span key={holding.symbol} className={styles.holding}>
                    <b>{holding.symbol}</b> {percent(holding.pct_of_max)} of max · stock {percent(holding.stock_pct_full)} full
                    {holding.stock_pct_full >= rules.fullPct ? (
                      <span className={ui.pill} data-tone="warn">
                        full
                      </span>
                    ) : null}
                  </span>
                ))}
              </dd>
            </>
          ) : null}
        </dl>
      ) : null}
      <ul className={styles.links}>
        {entry.links.map((link) => (
          <li key={`${link.a}-${link.b}`} className={styles.link}>
            <p className={styles.pair}>
              <b>{nameOf(link.a)}</b> <span aria-hidden="true">↔</span>
              <span className={ui.srOnly}>and</span> <b>{nameOf(link.b)}</b>
            </p>
            <ul className={styles.why}>
              {linkLines(link, nameOf, rules).map((line, index) => (
                <li key={`${line.kind}-${index}`}>
                  {line.text}
                  {line.detail ? <span className={styles.detail}>{line.detail}</span> : null}
                </li>
              ))}
            </ul>
          </li>
        ))}
      </ul>
    </li>
  );
}

const entryKey = (entry: AltEntry) => entry.accounts.map((account) => account.id).join("-") || entry.links.map((link) => `${link.a}-${link.b}`).join(".");

/** The API answers 404 not_found to anyone the alt-watch flag isn't on for. */
const errorText = (caught: unknown) =>
  caught instanceof Error && caught.message === "not_found" ? "Alt watch isn’t on for your account (the alt-watch flag), or the API doesn’t have it yet." : adminErrorText(caught);

/**
 * Accounts that look like one player: groups tied together by two different kinds of evidence
 * (Credit between them, hand-offs, orders together, sign-ins together, same place, look-alike
 * names), ranked by value moved between them, then leads with one kind only. Read-only; freeze or
 * suspend from the user's page.
 */
export function AdminAltWatch() {
  const access = useAdminAccess();
  const now = useNow(30_000);
  const [days, setDays] = useState(30);
  const [report, setReport] = useState<AltWatch | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!access.initialized || !access.isAdmin) return;
    let cancelled = false;
    fetchAltWatch(days)
      .then((data) => !cancelled && (setReport(data), setError(null)))
      .catch((caught) => !cancelled && setError(errorText(caught)));
    return () => {
      cancelled = true;
    };
  }, [access.initialized, access.isAdmin, days]);

  if (!access.initialized) return <AdminLoading title="Alt watch" />;
  if (!access.isAdmin) return <AdminGate title="Alt watch" signedIn={access.signedIn} need="admins" headline="Admins only." />;

  // The answer for the window on screen (null while another window loads).
  const current = report && report.days === days ? report : null;
  const rules = report?.rules ?? DEFAULT_RULES;
  const waiting = <p className={ui.empty}>{error ? "Couldn’t load this window." : "Loading…"}</p>;

  return (
    <AdminFrame
      title="Alt watch"
      blurb="Accounts tied together by two different kinds of evidence, ranked by how much value moved between them; a lead has only one kind. Nothing here is proof, so look closely before you freeze or suspend anyone from their user page."
    >
      <div className={ui.tabs} role="tablist" aria-label="Window">
        {WINDOWS.map((value) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={days === value}
            onClick={() => {
              setDays(value);
              setError(null);
            }}
          >
            Last {value} days
          </button>
        ))}
      </div>
      {error ? <Notice>{error}</Notice> : null}
      {report && !report.ip_linking ? <Notice tone="info">IP linking is off: IP_HASH_SALT isn’t set on the API, so no IP addresses are compared.</Notice> : null}
      {report && !report.device_linking ? (
        <Notice tone="info">
          Device linking is off. It’s off until DEVICE_COOKIE is turned on for the API, so no device cookie is set or recorded, and this page uses no device ids. Same place
          means a shared IP address.
        </Notice>
      ) : null}
      {report ? (
        <p className={styles.coverage}>
          IP hashes for {plural(report.ip_accounts, "account")}
          {report.device_linking && report.device_accounts !== null ? <> · device ids for {plural(report.device_accounts, "account")}</> : null} · worked out{" "}
          {ago(report.generated_at, now)} ago
          {report.device_linking && report.device_accounts !== null && (report.device_accounts < report.ip_accounts || report.device_accounts < 50) ? (
            <span>Device ids are only recorded since device linking was turned on, so accounts that haven’t signed in since don’t have one yet.</span>
          ) : null}
        </p>
      ) : null}

      <Section
        title="Groups"
        count={current ? current.groups.length : "…"}
        tone={current?.groups.length ? "warn" : undefined}
        hint="Tied by two or more different kinds of evidence. Most value moved first."
      >
        {!current ? (
          waiting
        ) : current.groups.length ? (
          <ul className={styles.list}>
            {current.groups.map((entry) => (
              <EntryCard key={entryKey(entry)} entry={entry} rules={current.rules} now={now} />
            ))}
          </ul>
        ) : (
          <p className={ui.empty}>No groups in the last {days} days.</p>
        )}
      </Section>

      <Section title="Leads" count={current ? current.leads.length : "…"} hint="One kind of evidence only: worth a look, weak on its own.">
        {!current ? (
          waiting
        ) : current.leads.length ? (
          <ul className={styles.list}>
            {current.leads.map((lead) => (
              <EntryCard key={`${lead.kind}-${entryKey(lead)}`} entry={lead} lead={lead.kind} rules={current.rules} now={now} />
            ))}
          </ul>
        ) : (
          <p className={ui.empty}>No leads in the last {days} days.</p>
        )}
      </Section>

      <Section title="How it links accounts">
        <dl className={styles.explain}>
          <dt>{KIND_LABEL.credit}</dt>
          <dd>Credit moved between them: card sales, direct trades, staked duels (a forfeit counts), or bets on opposite sides of the same prediction pools.</dd>
          <dt>{KIND_LABEL.handoff}</dt>
          <dd>
            One sold a stock and the other bought about as many right after (or just after the next tick, when sold shares come back), at least {rules.handoffMin} times,
            with {share(rules.handoffSellerShare)} or more of the seller’s sales going to that buyer while few others were buying.
          </dd>
          <dt>{KIND_LABEL.orders}</dt>
          <dd>
            They ordered the same stock on the same side within {seconds(rules.orderGapSeconds)} of each other at least {rules.ordersMin} times, making up{" "}
            {share(rules.ordersRatio)} or more of the quieter account’s orders. Orders within {rules.tickQuietMinutes} minutes of a tick don’t count, since everyone piles in then.
          </dd>
          <dt>{KIND_LABEL.sessions}</dt>
          <dd>
            They signed in within {seconds(rules.sessionGapSeconds)} of each other at least {rules.sessionMin} times, like one person switching accounts.
          </dd>
          <dt>{KIND_LABEL.place}</dt>
          <dd>
            {report && !report.device_linking ? (
              <>They used the same IP address.</>
            ) : (
              <>They used the same IP address or the same browser (its device id). Both together still count as one kind, since a family computer gives both.</>
            )}{" "}
            A shared IP alone is never listed: homes, schools and phone networks share them. Each user’s page shows those.
          </dd>
          <dt>{KIND_LABEL.lookalike}</dt>
          <dd>The same username stem, or the same inbox name at the same email domain. A shared uncommon domain alone doesn’t count: a school or small provider gives everyone the same one.</dd>
        </dl>
        <p className={styles.note}>
          Two different kinds make a group; one kind alone is a lead. Holdings never link anyone, since several big holders of a full stock is normal: they show what a group could do
          to a stock and break ties in the ranking.
        </p>
      </Section>
    </AdminFrame>
  );
}
