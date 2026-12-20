"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import { Oshimark } from "@/app/components/common/oshimark";
import { RankRow, Seg, useAssetMap } from "@/app/components/market/bits";
import { listLayout } from "@/app/lib/report-lists.mjs";
import ui from "@/app/components/market/market.module.scss";
import styles from "@/app/components/market/report-lists.module.scss";

// The report's ranked lists. Each shows its top few; opening one spreads it across the full width,
// numbered, with every talent on it. One is open at a time, and it keeps its place on the page.

/** Rows a panel one column wide shows before it's opened (report-lists.module.scss has the same number). */
const TOP = 6;

export type ListEntry = ComponentProps<typeof RankRow> & {
  /** Set when a talent can be listed more than once. */
  id?: string;
  /** Which of the list's `groups` this row is in. */
  group?: string;
};

export type ReportList = {
  id: string;
  title: string;
  hint?: string;
  tone?: "up" | "down";
  /** Every row, best first. */
  entries: ListEntry[];
  /** Shown when there are none. */
  empty: ReactNode;
  /** Talents the list leaves out, named once it's open so that everyone is accounted for. */
  rest?: { label: string; symbols: string[] };
  /** Ways to narrow an opened list. */
  groups?: Array<{ value: string; label: string }>;
};

/** Just who they are: these are past days too, so no price or move of today's. */
function Rest({ label, symbols }: { label: string; symbols: string[] }) {
  const bySymbol = useAssetMap();
  return (
    <p className={styles.rest}>
      <span>{label}</span>
      {symbols.map((symbol) => (
        <Link key={symbol} href={`/stocks/${encodeURIComponent(symbol)}`} data-peek-stock={symbol} prefetch={false}>
          <Oshimark icon={bySymbol.get(symbol.toUpperCase())?.icon} symbol={symbol} size={14} />
          {symbol}
        </Link>
      ))}
    </p>
  );
}

function Panel({ list, open, onToggle, layout, refOf }: { list: ReportList; open: boolean; onToggle: () => void; layout: { wide: { order: number; span: number }; mid: { order: number; span: number } }; refOf: (node: HTMLElement | null) => void }) {
  const [group, setGroup] = useState("all");
  const { wide, mid } = layout;
  const total = list.entries.length;
  const shown = open ? (group === "all" ? list.entries : list.entries.filter((entry) => entry.group === group)) : list.entries.slice(0, TOP * Math.max(wide.span, mid.span));
  const rowsId = `report-list-${list.id}`;
  return (
    <section
      ref={refOf}
      className={styles.panel}
      aria-labelledby={`${rowsId}-h`}
      data-open={open || undefined}
      data-wide={wide.span}
      data-mid={mid.span}
      style={{ "--wide-order": wide.order, "--wide-span": wide.span, "--mid-order": mid.order, "--mid-span": mid.span } as CSSProperties}
    >
      <div className={ui.secHead}>
        <h2 id={`${rowsId}-h`} className={list.tone ? ui[list.tone] : undefined}>
          {list.title}
          {open ? <small className={styles.count}>{shown.length}</small> : null}
        </h2>
        {open && list.groups && list.groups.length > 1 ? (
          <Seg options={[{ value: "all", label: "ALL" }, ...list.groups.map((entry) => ({ value: entry.value, label: entry.label.toUpperCase() }))]} value={group} onChange={setGroup} label={`${list.title}: which adjustment`} />
        ) : list.hint ? (
          <span className={ui.aside}>{list.hint}</span>
        ) : null}
      </div>
      {shown.length ? (
        <div className={styles.rows} id={rowsId} key={open ? `open-${group}` : "top"}>
          {shown.map((row) => (
            <RankRow key={row.id ?? row.symbol} symbol={row.symbol} icon={row.icon} detail={row.detail} bar={row.bar} tone={row.tone} value={row.value} valueTone={row.valueTone} />
          ))}
        </div>
      ) : (
        <p className={`${ui.empty} ${styles.rowsEnd}`}>{total ? "None here." : list.empty}</p>
      )}
      {open && list.rest?.symbols.length ? <Rest {...list.rest} /> : null}
      {total > TOP ? (
        <button
          type="button"
          className={styles.more}
          aria-expanded={open}
          aria-controls={rowsId}
          // Nothing more to show where the panel is already wide enough for every row.
          data-full-wide={total <= TOP * wide.span || undefined}
          data-full-mid={total <= TOP * mid.span || undefined}
          onClick={() => {
            setGroup("all");
            onToggle();
          }}
        >
          {open ? "Show less" : `Show all ${total}`}
          <i aria-hidden="true" />
        </button>
      ) : null}
    </section>
  );
}

/** The lists side by side: `wide` columns on a desktop, two on a tablet, one on a phone. */
export function ReportLists({ lists, wide = 4, className }: { lists: ReportList[]; wide?: 2 | 4; className?: string }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const panels = useRef(new Map<string, HTMLElement>());
  /** The panel just opened or closed. */
  const touched = useRef<string | null>(null);

  // Closing a long list (or opening one under another) can leave its heading scrolled out of sight.
  useLayoutEffect(() => {
    const panel = touched.current ? panels.current.get(touched.current) : null;
    touched.current = null;
    // The market tabs stay pinned, so anything above their bottom edge is covered.
    const covered = document.querySelector(`.${ui.tabs}`)?.getBoundingClientRect().bottom ?? 0;
    if (panel && panel.getBoundingClientRect().top < covered) panel.scrollIntoView({ block: "start" });
  }, [openId]);

  const open = lists.findIndex((list) => list.id === openId);
  const onWide = listLayout(lists.length, open, wide);
  const onMid = listLayout(lists.length, open, 2);
  return (
    <div className={[styles.lists, className].filter(Boolean).join(" ")} data-cols={wide}>
      {lists.map((list, index) => (
        <Panel
          key={list.id}
          list={list}
          open={index === open}
          layout={{ wide: onWide[index], mid: onMid[index] }}
          refOf={(node) => {
            if (node) panels.current.set(list.id, node);
            else panels.current.delete(list.id);
          }}
          onToggle={() => {
            touched.current = list.id;
            setOpenId((current) => (current === list.id ? null : list.id));
          }}
        />
      ))}
    </div>
  );
}
