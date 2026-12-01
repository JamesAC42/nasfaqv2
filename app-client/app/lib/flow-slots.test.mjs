import assert from "node:assert/strict";
import test from "node:test";
import { axisCursor, BATCH_MS, flowAxis, MINUTE_MS, slotFlow } from "./flow-slots.mjs";

// 14:46:30 UTC; the coming batch executes at 14:50.
const NOW = Date.parse("2026-12-01T14:46:30Z");
const EXECUTE_AT = Date.parse("2026-12-01T14:50:00Z");
const point = (iso, buy, sell = 0) => ({ bucket: iso, buy_quantity: buy, sell_quantity: sell });

test("the coming batch is ten one-minute slots ending when it executes", () => {
  const axis = flowAxis("current_tick", { now: NOW, executeAt: EXECUTE_AT });
  assert.deepEqual(axis, { start: Date.parse("2026-12-01T14:40:00Z"), step: MINUTE_MS, count: 10 });
  // Without the queue's execute time it falls back to the clock's next batch.
  assert.deepEqual(flowAxis("current_tick", { now: NOW }), axis);
});

test("one minute of buys is one slot, where it happened", () => {
  const axis = flowAxis("current_tick", { now: NOW, executeAt: EXECUTE_AT });
  const slots = slotFlow([point("2026-12-01T14:43:00Z", 180)], axis);
  assert.equal(slots.length, 10);
  assert.deepEqual(slots[3], { buy: 180, sell: 0 });
  assert.equal(slots.filter((slot) => slot.buy || slot.sell).length, 1);
});

test("buckets outside the window land in the nearest slot, so the bars add up", () => {
  const axis = flowAxis("current_tick", { now: NOW, executeAt: EXECUTE_AT });
  const slots = slotFlow([point("2026-12-01T13:00:00Z", 5, 2), point("2026-12-01T15:30:00Z", 7), point(null, 1)], axis);
  assert.deepEqual(slots[0], { buy: 5, sell: 2 });
  assert.deepEqual(slots[9], { buy: 8, sell: 0 });
  assert.equal(slots.reduce((sum, slot) => sum + slot.buy + slot.sell, 0), 15);
});

test("the last hour is sixty minutes ending with the current one", () => {
  const axis = flowAxis("per_minute", { now: NOW });
  assert.equal(axis.count, 60);
  assert.equal(axis.start + 59 * MINUTE_MS, Date.parse("2026-12-01T14:46:00Z"));
  const slots = slotFlow([point("2026-12-01T14:46:00Z", 3), point("2026-12-01T13:47:00Z", 0, 4)], axis);
  assert.deepEqual([slots[59], slots[0]], [{ buy: 3, sell: 0 }, { buy: 0, sell: 4 }]);
});

test("the day is 144 batches ending with the next one", () => {
  const axis = flowAxis("cycles_24h", { now: NOW });
  assert.equal(axis.count, 144);
  assert.equal(axis.step, BATCH_MS);
  assert.equal(axis.start + 143 * BATCH_MS, EXECUTE_AT);
  const slots = slotFlow([point("2026-12-01T14:50:00Z", 9), point("2026-12-01T14:40:00Z", 0, 6)], axis);
  assert.deepEqual([slots[143], slots[142]], [{ buy: 9, sell: 0 }, { buy: 0, sell: 6 }]);
});

test("the cursor marks how far into the batch now is", () => {
  const axis = flowAxis("current_tick", { now: NOW, executeAt: EXECUTE_AT });
  assert.equal(axisCursor(axis, NOW), 0.65);
  assert.equal(axisCursor(axis, EXECUTE_AT + 1000), 1);
});
