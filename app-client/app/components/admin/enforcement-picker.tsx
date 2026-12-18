"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { fetchAltWatch, fetchUserDirectory, type AltEntry, type AltLead, type DirectoryUser } from "@/app/components/admin/admin-api";
import { KIND_LABEL, plural } from "@/app/components/admin/admin-alt-watch";
import { adminErrorText, adminUi as ui, ago, fmtCount } from "@/app/components/admin/admin-ui";
import { addPicks, isList, parseList, pickerSections, picksFrom, topRow } from "@/app/lib/enforcement-picks.mjs";
import styles from "@/app/components/admin/enforcement-picker.module.scss";

// The account picker at the top of /admin/enforcement: search or browse, tick, then load the case.
// Alt watch accounts come first, then suspended ones, then everyone else (enforcement-picks.mjs).
// A pasted list of names or ids still works: it goes straight into the picks. It reads the two
// endpoints /admin/alt-watch and /admin/users use, separately, so a slow or failed Alt watch read
// never holds up the search.

type Pick = import("@/app/lib/enforcement-picks.mjs").Pick;
type PickerRow = import("@/app/lib/enforcement-picks.mjs").PickerRow;
type PickerSection = import("@/app/lib/enforcement-picks.mjs").PickerSection;

type Directory = { term: string; users: DirectoryUser[]; total: number; page: number; suspended: DirectoryUser[]; suspendedTotal: number };
type AltState = { status: "loading" | "ready" | "failed"; groups: AltEntry[]; leads: AltLead[] };

/** Alt watch's own default window, so both pages show the same groups (and share the API's cache). */
const ALT_DAYS = 30;
const SEARCH_DEBOUNCE_MS = 200;
const PAGE_SIZE = 50;
const SUSPENDED_MAX = 100;
/** Leads and suspended accounts shown before "Show all". */
const ROWS_SHOWN = 6;
/** Accounts younger than this many days get flagged as new, as on Alt watch. */
const NEW_DAYS = 14;

const SECTION_TITLE: Record<PickerSection["type"], string> = {
  group: "Alt watch group",
  alt: "Alt watch",
  leads: "Alt watch leads",
  suspended: "Suspended or banned",
  rest: "Everyone else, newest first",
};

const BLOCKED_TEXT = { admin: "Admins can’t be banned here", self: "That’s you" } as const;

async function readDirectory(term: string): Promise<Directory> {
  const base = { q: term, sort: "joined", dir: "desc", page: 1 } as const;
  const [all, suspended] = await Promise.all([
    fetchUserDirectory({ ...base, filter: "all", limit: PAGE_SIZE }),
    fetchUserDirectory({ ...base, filter: "suspended", limit: SUSPENDED_MAX }),
  ]);
  return { term, users: all.users, total: all.total, page: 1, suspended: suspended.users, suspendedTotal: suspended.total };
}

function Row({
  row,
  checked,
  disabled,
  onToggle,
  showKinds,
  enter,
  now,
}: {
  row: PickerRow;
  checked: boolean;
  disabled: boolean;
  onToggle: (row: PickerRow) => void;
  showKinds: boolean;
  /** Pressing Enter in the search box adds this one. */
  enter: boolean;
  now: number;
}) {
  const days = Math.max(0, Math.floor((now - Date.parse(row.created_at)) / 86_400_000));
  return (
    <li>
      <label className={styles.row} data-checked={checked || undefined} data-off={row.blocked ? true : undefined} title={row.blocked ? BLOCKED_TEXT[row.blocked] : undefined}>
        <input type="checkbox" checked={checked} disabled={disabled || Boolean(row.blocked)} onChange={() => onToggle(row)} />
        <span className={styles.name}>
          <b>{row.username}</b> <small>#{row.id}</small>
          {row.blocked ? (
            <span className={ui.pill} data-tone="dim">
              {row.blocked === "self" ? "You" : "Admin"}
            </span>
          ) : null}
          {row.state ? (
            <span className={ui.pill} data-tone="warn">
              {row.state === "banned" ? "Banned" : "Suspended"}
            </span>
          ) : null}
          {showKinds
            ? row.kinds.map((kind) => (
                <span key={kind} className={ui.pill} data-tone="blue">
                  {KIND_LABEL[kind]}
                </span>
              ))
            : null}
          {enter ? <kbd className={styles.enter}>Enter adds</kbd> : null}
        </span>
        <small className={styles.when}>
          <span data-new={days < NEW_DAYS || undefined}>{fmtCount(days)}d old</span> · {row.last_seen_at ? `seen ${ago(row.last_seen_at, now)} ago` : "not seen"}
        </small>
      </label>
    </li>
  );
}

export function EnforcementPicker({
  picks,
  onPicks,
  onLoad,
  loading,
  max,
  open,
  onOpen,
  version,
  selfId,
  now,
}: {
  picks: Pick[];
  onPicks: (update: (current: Pick[]) => Pick[]) => void;
  onLoad: () => void;
  loading: boolean;
  max: number;
  /** Whether the list shows. The page closes it once a case is on screen. */
  open: boolean;
  onOpen: (open: boolean) => void;
  /** Bumped after a ban, so the list reads who's suspended again. */
  version: number;
  selfId: string | null;
  now: number;
}) {
  const [query, setQuery] = useState("");
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [alt, setAlt] = useState<AltState>({ status: "loading", groups: [], leads: [] });
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const input = useRef<HTMLInputElement | null>(null);
  /** Only the latest directory read lands. */
  const request = useRef(0);

  const term = query.trim().toLowerCase();
  const typedList = isList(query);

  useEffect(() => {
    if (!open || alt.status !== "loading") return;
    let live = true;
    fetchAltWatch(ALT_DAYS).then(
      (report) => live && setAlt({ status: "ready", groups: report.groups, leads: report.leads }),
      () => live && setAlt({ status: "failed", groups: [], leads: [] }),
    );
    return () => {
      live = false;
    };
  }, [open, alt.status]);

  useEffect(() => {
    if (!open || typedList) return;
    const id = ++request.current;
    const timer = setTimeout(
      async () => {
        setBusy(true);
        try {
          const next = await readDirectory(term);
          if (id !== request.current) return;
          setDirectory(next);
          setError(null);
        } catch (caught) {
          if (id === request.current) setError(adminErrorText(caught));
        } finally {
          if (id === request.current) setBusy(false);
        }
      },
      term ? SEARCH_DEBOUNCE_MS : 0,
    );
    return () => clearTimeout(timer);
  }, [open, term, typedList, version]);

  const shownTerm = typedList ? "" : term;
  const sections = useMemo(
    () => pickerSections({ groups: alt.groups, leads: alt.leads, suspended: directory?.suspended, users: directory?.users, q: shownTerm, selfId }),
    [alt, directory, shownTerm, selfId],
  );
  const pickedIds = new Set(picks.flatMap((pick) => (pick.id === null ? [] : [pick.id])));
  /** The directory on screen answers what's in the box. */
  const current = directory?.term === shownTerm;
  const enterRow = term && !typedList && current ? topRow(sections, term, pickedIds) : null;
  const matches = sections.reduce((total, section) => total + section.rows.length, 0);
  const more = current && directory ? directory.total - directory.users.length : 0;
  const tooMany = picks.length > max;
  const canLoad = picks.length > 0 && !tooMany && !loading;

  const add = (added: Pick[]) => onPicks((list) => addPicks(list, added));
  const remove = (ids: Set<number>) => onPicks((list) => list.filter((pick) => pick.id === null || !ids.has(pick.id)));
  const asPick = (row: PickerRow): Pick => ({ id: row.id, label: row.username });
  const toggle = (row: PickerRow) => (pickedIds.has(row.id) ? remove(new Set([row.id])) : add([asPick(row)]));

  const addTyped = (text: string) => {
    add(picksFrom(parseList(text), sections.flatMap((section) => section.rows)));
    setQuery("");
  };

  // Enter adds the top match and clears the box for the next name; with nothing typed it loads the case.
  const onEnter = async () => {
    if (loading) return;
    if (!term) {
      if (canLoad) onLoad();
      return;
    }
    if (typedList) {
      addTyped(query);
      return;
    }
    let row = enterRow;
    if (!current) {
      // Typed faster than the search: read this name now instead of adding a match for the last one.
      const id = ++request.current;
      setBusy(true);
      try {
        const next = await readDirectory(term);
        if (id !== request.current) return;
        setDirectory(next);
        setError(null);
        row = topRow(pickerSections({ groups: alt.groups, leads: alt.leads, suspended: next.suspended, users: next.users, q: term, selfId }), term, pickedIds);
      } catch (caught) {
        if (id === request.current) setError(adminErrorText(caught));
        return;
      } finally {
        if (id === request.current) setBusy(false);
      }
    }
    if (!row) return;
    add([asPick(row)]);
    setQuery("");
  };

  const loadMore = async () => {
    if (!directory || busy) return;
    const id = ++request.current;
    setBusy(true);
    try {
      const next = await fetchUserDirectory({ q: directory.term, filter: "all", sort: "joined", dir: "desc", page: directory.page + 1, limit: PAGE_SIZE });
      if (id !== request.current) return;
      // An empty page is the end, whatever the total said when the list was first read.
      setDirectory({ ...directory, users: [...directory.users, ...next.users], total: next.users.length ? next.total : directory.users.length, page: next.page });
      setError(null);
    } catch (caught) {
      if (id === request.current) setError(adminErrorText(caught));
    } finally {
      if (id === request.current) setBusy(false);
    }
  };

  /** A search with spaces in it that could be several names. */
  const words = term && !typedList ? parseList(query) : [];

  return (
    <form
      className={styles.picker}
      onSubmit={(event) => {
        event.preventDefault();
        if (canLoad) onLoad();
      }}
    >
      <div className={styles.top}>
        <label className={`${ui.field} ${styles.search}`}>
          <span>Find players</span>
          <input
            ref={input}
            type="search"
            className={ui.input}
            value={query}
            placeholder="Username or #id, or paste a list"
            autoComplete="off"
            spellCheck={false}
            onClick={() => onOpen(true)}
            onChange={(event) => {
              setQuery(event.target.value);
              onOpen(true);
            }}
            onPaste={(event) => {
              const text = event.clipboardData.getData("text");
              if (loading || !isList(text)) return;
              event.preventDefault();
              addTyped(text);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              void onEnter();
            }}
          />
        </label>
        <button type="button" className={ui.btn} aria-expanded={open} aria-controls="enforcement-picker-list" onClick={() => onOpen(!open)}>
          {open ? "Hide the list" : "Browse players"}
        </button>
        <button type="submit" className={ui.btnPrimary} disabled={!canLoad}>
          {loading ? "Loading…" : picks.length ? `Load ${plural(picks.length, "account")}` : "Load"}
        </button>
      </div>

      {/* Always here, so the list doesn't move under the pointer at the first pick. */}
      <div className={styles.picked}>
        {picks.length ? (
          <>
            <ul className={styles.chips} aria-label="Picked accounts">
              {picks.map((pick) => (
                <li key={pick.id === null ? `name:${pick.label.toLowerCase()}` : pick.id}>
                  <button
                    type="button"
                    className={styles.chip}
                    data-typed={pick.id === null || undefined}
                    title={pick.id === null ? "Typed in: matched to an account when you load" : undefined}
                    aria-label={`Remove ${pick.label}`}
                    disabled={loading}
                    onClick={() => {
                      onPicks((list) => list.filter((entry) => entry !== pick));
                      input.current?.focus();
                    }}
                  >
                    {pick.label}
                    <span aria-hidden="true">×</span>
                  </button>
                </li>
              ))}
            </ul>
            <button
              type="button"
              className={ui.btnGhost}
              disabled={loading}
              onClick={() => {
                onPicks(() => []);
                input.current?.focus();
              }}
            >
              Clear
            </button>
          </>
        ) : (
          <p className={styles.none}>Nobody picked yet.</p>
        )}
      </div>
      {tooMany ? (
        <p className={ui.inlineError}>
          {fmtCount(picks.length)} picked, {fmtCount(max)} at most. Take some out.
        </p>
      ) : null}

      {open ? (
        <div id="enforcement-picker-list" className={styles.list} data-busy={busy || undefined}>
          <p className={ui.srOnly} role="status">
            {term && current ? `${plural(matches, "player")} found` : ""}
          </p>
          {error ? (
            <p className={styles.note} data-tone="warn">
              The player list couldn’t be read: {error}
            </p>
          ) : null}
          {typedList ? <p className={styles.note}>Press Enter to add {plural(parseList(query).length, "account")}.</p> : null}
          {alt.status === "loading" ? <p className={styles.note}>Reading Alt watch…</p> : null}
          {alt.status === "failed" ? <p className={styles.note}>Alt watch couldn’t be read just now, so its accounts aren’t marked or listed first.</p> : null}

          {sections.map((section) => {
            const rows = section.rows;
            const capped = !shownTerm && (section.type === "leads" || section.type === "suspended") && rows.length > ROWS_SHOWN && !expanded.has(section.key);
            const pickable = rows.filter((row) => !row.blocked);
            const allPicked = pickable.length > 0 && pickable.every((row) => pickedIds.has(row.id));
            return (
              <section key={section.key} className={styles.section} aria-label={SECTION_TITLE[section.type]}>
                <header className={styles.head}>
                  <h3>
                    {SECTION_TITLE[section.type]}
                    {section.type === "rest" ? null : <b>{section.type === "group" ? plural(rows.length, "account") : fmtCount(rows.length)}</b>}
                  </h3>
                  {section.kinds.map((kind) => (
                    <span key={kind} className={ui.pill} data-tone="blue">
                      {KIND_LABEL[kind]}
                    </span>
                  ))}
                  {section.type === "group" && pickable.length ? (
                    <button
                      type="button"
                      className={ui.btnGhost}
                      disabled={loading}
                      onClick={() => (allPicked ? remove(new Set(pickable.map((row) => row.id))) : add(pickable.map(asPick)))}
                    >
                      {allPicked ? "Take out" : "Add"} all {fmtCount(pickable.length)}
                    </button>
                  ) : null}
                </header>
                <ul className={styles.rows}>
                  {(capped ? rows.slice(0, ROWS_SHOWN) : rows).map((row) => (
                    <Row
                      key={row.id}
                      row={row}
                      checked={pickedIds.has(row.id)}
                      disabled={loading}
                      onToggle={toggle}
                      showKinds={section.type === "leads" || section.type === "alt"}
                      enter={enterRow?.id === row.id && !pickedIds.has(row.id)}
                      now={now}
                    />
                  ))}
                </ul>
                {capped ? (
                  <button type="button" className={`${ui.btnGhost} ${styles.more}`} onClick={() => setExpanded((keys) => new Set([...keys, section.key]))}>
                    Show all {fmtCount(rows.length)}
                  </button>
                ) : null}
                {section.type === "suspended" && !capped && directory && directory.suspendedTotal > directory.suspended.length ? (
                  <p className={styles.note}>
                    The newest {fmtCount(directory.suspended.length)} of {fmtCount(directory.suspendedTotal)}. Search to find the others.
                  </p>
                ) : null}
              </section>
            );
          })}

          {more > 0 ? (
            <button type="button" className={`${ui.btnGhost} ${styles.more}`} disabled={busy} onClick={() => void loadMore()}>
              {busy ? "Loading…" : "Show more players"}
            </button>
          ) : null}
          {!sections.length && !error ? (
            <p className={styles.note}>
              {!current ? (
                shownTerm ? "Searching…" : "Reading players…"
              ) : (
                <>
                  No player matches “{query.trim()}”.{" "}
                  {words.length > 1 ? (
                    <button type="button" className={ui.btnGhost} disabled={loading} onClick={() => addTyped(words.join(","))}>
                      Add it as {fmtCount(words.length)} separate names
                    </button>
                  ) : null}
                </>
              )}
            </p>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
