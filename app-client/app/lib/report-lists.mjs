// The ranked lists on /market/report: where each panel sits while one of them is opened to show every
// talent, and the rows behind the adjustment and volume lists. Plain JavaScript so `npm test` can run
// it without a build (report-lists.test.mjs).

/**
 * @typedef {import("./types").SessionBreakdown} SessionBreakdown
 * @typedef {import("./types").TickReason} TickReason
 */

/** A move smaller than this (a fraction) shows as 0.00%, so it counts as no change. */
export const FLAT = 0.00005;

/**
 * Where each panel goes in a grid `cols` wide: its CSS `order` and how many columns it spans.
 *
 * The opened panel takes the full width at the start of its own row, so its top edge stays where it
 * was clicked. The rows above it don't move, and its neighbors and everything after flow in below.
 * Whatever is left on the last row widens to fill it, so the grid never ends in blank space.
 * @param {number} count
 * @param {number} open the opened panel's index, -1 for none
 * @param {number} cols
 * @returns {{ order: number; span: number }[]}
 */
export function listLayout(count, open, cols) {
  const rowStart = open >= 0 ? open - (open % cols) : 0;
  const after = [];
  for (let i = rowStart; i < count; i += 1) if (i !== open) after.push(i);
  const last = after.slice(after.length - (after.length % cols));
  const spare = last.length ? cols - last.length : 0;
  return Array.from({ length: count }, (_, i) => {
    if (i === open) return { order: rowStart * 2, span: cols };
    const at = last.indexOf(i);
    // The spare columns go to the last panels on the row, shared as evenly as they divide.
    const extra = at < 0 ? 0 : Math.floor(spare / last.length) + (at >= last.length - (spare % last.length) ? 1 : 0);
    return { order: i * 2 + 1, span: 1 + extra };
  });
}

/**
 * Every adjustment that has landed on a day, one row per talent and adjustment.
 * @param {SessionBreakdown} session
 * @returns {{ symbol: string; key: string; applied_at: string | null; move: number; reasons: TickReason[] }[]}
 */
export function adjustmentMoves(session) {
  return session.assets.flatMap((asset) =>
    asset.steps.flatMap((step) =>
      step.before !== null && step.after !== null && step.before > 0
        ? [{ symbol: asset.symbol, key: step.key, applied_at: step.applied_at, move: step.after / step.before - 1, reasons: step.reasons ?? [] }]
        : [],
    ),
  );
}

/**
 * Talents by how their share volume changed against the session before: `faster` (biggest rise
 * first), `quieter` (biggest drop first; of the ones that stopped trading, the busiest before that),
 * `same`, and `fresh` (traded now but not the session before, so there's no percentage; most shares
 * first). Ones that traded on neither day are left out.
 * @template {{ volume: number; volumeBefore: number | null }} T
 * @param {T[]} rows
 * @returns {{ faster: { row: T; change: number }[]; quieter: { row: T; change: number }[]; same: T[]; fresh: T[] }}
 */
export function volumeShift(rows) {
  const changed = rows.flatMap((row) => (row.volumeBefore !== null && row.volumeBefore > 0 ? [{ row, change: row.volume / row.volumeBefore - 1 }] : []));
  return {
    faster: changed.filter((entry) => entry.change > FLAT).sort((a, b) => b.change - a.change || b.row.volume - a.row.volume),
    quieter: changed.filter((entry) => entry.change < -FLAT).sort((a, b) => a.change - b.change || (b.row.volumeBefore ?? 0) - (a.row.volumeBefore ?? 0)),
    same: changed.filter((entry) => Math.abs(entry.change) <= FLAT).map((entry) => entry.row),
    fresh: rows.filter((row) => row.volume > 0 && row.volumeBefore === 0).sort((a, b) => b.volume - a.volume),
  };
}
