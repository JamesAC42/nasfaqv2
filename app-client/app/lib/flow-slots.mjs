// The activity page's order-flow chart on a fixed time axis. Each window has its own slots (a minute
// of the coming batch, a minute of the last hour, a 10-minute batch of the day), so a lone minute of
// orders is one slim bar where it happened, not one bar stretched across the chart. Plain JavaScript
// so `npm test` can run it without a build (flow-slots.test.mjs).

export const MINUTE_MS = 60_000;
/** Orders fill in 10-minute batches on the clock (market-clock.ts). */
export const BATCH_MS = 10 * MINUTE_MS;

/**
 * @typedef {"current_tick" | "per_minute" | "cycles_24h"} FlowMode
 * @typedef {{ bucket: string | null; buy_quantity: number; sell_quantity: number }} FlowPoint
 * @typedef {{ start: number; step: number; count: number }} FlowAxis
 * @typedef {{ buy: number; sell: number }} FlowSlot
 */

/**
 * The slots for a window, at `now`. The coming batch runs the 10 minutes before it executes; the
 * last hour ends with the current minute; the day's batches end with the next one, which the API
 * already counts while its orders wait.
 * @param {FlowMode} mode
 * @param {{ now: number; executeAt?: number | null }} at
 * @returns {FlowAxis}
 */
export function flowAxis(mode, { now, executeAt = null }) {
  if (mode === "current_tick") {
    const end = executeAt ?? (Math.floor(now / BATCH_MS) + 1) * BATCH_MS;
    return { start: end - BATCH_MS, step: MINUTE_MS, count: 10 };
  }
  if (mode === "per_minute") {
    const minute = Math.floor(now / MINUTE_MS) * MINUTE_MS;
    return { start: minute - 59 * MINUTE_MS, step: MINUTE_MS, count: 60 };
  }
  const next = (Math.floor(now / BATCH_MS) + 1) * BATCH_MS;
  return { start: next - 143 * BATCH_MS, step: BATCH_MS, count: 144 };
}

/**
 * Each point's shares summed into its slot. A bucket before the first slot or after the last goes in
 * the nearest one (orders queued while trading was paused), so the bars add up to the totals.
 * @param {FlowPoint[]} points
 * @param {FlowAxis} axis
 * @returns {FlowSlot[]}
 */
export function slotFlow(points, axis) {
  const slots = Array.from({ length: axis.count }, () => ({ buy: 0, sell: 0 }));
  for (const point of points) {
    const at = point.bucket ? Date.parse(point.bucket) : Number.NaN;
    const index = Number.isFinite(at) ? Math.min(axis.count - 1, Math.max(0, Math.floor((at - axis.start) / axis.step))) : axis.count - 1;
    slots[index].buy += point.buy_quantity || 0;
    slots[index].sell += point.sell_quantity || 0;
  }
  return slots;
}

/** Where `now` falls on the axis, 0 to 1. */
export function axisCursor(axis, now) {
  return Math.min(1, Math.max(0, (now - axis.start) / (axis.step * axis.count)));
}
