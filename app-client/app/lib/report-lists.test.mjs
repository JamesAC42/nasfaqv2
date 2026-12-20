import assert from "node:assert/strict";
import test from "node:test";
import { adjustmentMoves, listLayout, volumeShift } from "./report-lists.mjs";

/** The panels row by row, as the grid lays them out: ["0 1 2 3", "4444"] has panel 4 across all four columns. */
function drawn(count, open, cols) {
  const layout = listLayout(count, open, cols);
  const rows = [];
  let used = cols;
  for (const i of layout.map((_, index) => index).sort((a, b) => layout[a].order - layout[b].order)) {
    if (used + layout[i].span > cols) {
      rows.push([]);
      used = 0;
    }
    rows[rows.length - 1].push(...Array(layout[i].span).fill(i));
    used += layout[i].span;
  }
  return rows.map((row) => row.join(" "));
}

test("with nothing open, the last row widens to fill the grid", () => {
  assert.deepEqual(drawn(5, -1, 4), ["0 1 2 3", "4 4 4 4"]);
  assert.deepEqual(drawn(10, -1, 4), ["0 1 2 3", "4 5 6 7", "8 8 9 9"]);
  assert.deepEqual(drawn(7, -1, 4), ["0 1 2 3", "4 5 6 6"]);
  assert.deepEqual(drawn(5, -1, 2), ["0 1", "2 3", "4 4"]);
  assert.deepEqual(drawn(8, -1, 4), ["0 1 2 3", "4 5 6 7"]);
});

test("an opened panel takes its own row in place, and the rest flow in below", () => {
  assert.deepEqual(drawn(5, 0, 4), ["0 0 0 0", "1 2 3 4"]);
  assert.deepEqual(drawn(5, 2, 4), ["2 2 2 2", "0 1 3 4"]);
  assert.deepEqual(drawn(10, 5, 4), ["0 1 2 3", "5 5 5 5", "4 6 7 8", "9 9 9 9"]);
  assert.deepEqual(drawn(2, 1, 2), ["1 1", "0 0"]);
  assert.deepEqual(drawn(5, 4, 4), ["0 1 2 3", "4 4 4 4"]);
});

test("every layout fills every row, whatever is open", () => {
  for (const cols of [1, 2, 3, 4]) {
    for (let count = 1; count <= 12; count += 1) {
      for (let open = -1; open < count; open += 1) {
        const rows = drawn(count, open, cols);
        assert.ok(rows.every((row) => row.split(" ").length === cols), `${count} panels, ${open} open, ${cols} columns: ${JSON.stringify(rows)}`);
        assert.equal(new Set(rows.join(" ").split(" ")).size, count);
      }
    }
  }
});

test("a single column keeps its order", () => {
  assert.deepEqual(drawn(4, 2, 1), ["0", "1", "2", "3"]);
});

test("adjustment moves are the landed steps only, for every talent", () => {
  const step = (key, before, after, reasons = null) => ({ key, scheduled_at: "x", applied_at: before === null ? null : "2026-12-18T14:01:00Z", status: before === null ? "scheduled" : "applied", before, after, strength_pct: null, reasons });
  const moves = adjustmentMoves({
    assets: [
      { symbol: "AYA", open: 10, close: 12, steps: [step("open", 10, 11, [{ text: "Views up" }]), step("lunch", 11, 10.45), step("late", null, null)] },
      { symbol: "SUI", open: 20, close: 20, steps: [step("open", 20, 20)] },
    ],
  });
  assert.deepEqual(moves.map((move) => [move.symbol, move.key, Number(move.move.toFixed(4))]), [["AYA", "open", 0.1], ["AYA", "lunch", -0.05], ["SUI", "open", 0]]);
  assert.equal(moves[0].reasons[0].text, "Views up");
  assert.deepEqual(moves[1].reasons, []);
});

test("volume is compared with the session before, and first trades are kept apart", () => {
  const row = (symbol, volume, volumeBefore) => ({ symbol, volume, volumeBefore });
  const shift = volumeShift([row("A", 300, 100), row("B", 50, 100), row("C", 0, 100), row("D", 100, 100), row("E", 40, 0), row("F", 90, 0), row("G", 0, 0), row("H", 10, null), row("I", 900, 100), row("J", 0, 700)]);
  const names = (entries) => entries.map((entry) => (entry.row ?? entry).symbol);
  assert.deepEqual(names(shift.faster), ["I", "A"]);
  assert.deepEqual(names(shift.quieter), ["J", "C", "B"]);
  assert.equal(shift.quieter[0].change, -1);
  assert.deepEqual(names(shift.same), ["D"]);
  assert.deepEqual(names(shift.fresh), ["F", "E"]);
});
