import assert from "node:assert/strict";
import test from "node:test";
import { addPicks, carryTicks, isList, parseList, pickEntries, pickerSections, picksDiffer, picksFrom, topRow } from "./enforcement-picks.mjs";

const at = "2026-11-20T00:00:00Z";
const alt = (id, username, suspended = false) => ({ id, username, created_at: at, last_seen_at: null, email_verified: true, suspended, exchange_frozen: false });
const user = (id, username, extra = {}) => ({ id, username, created_at: at, last_seen_at: null, is_admin: false, suspension: null, ...extra });
const banned = { suspension: { reason: "alts", since: at, until: null, permanent: true, by: "mod" } };
const entry = (accounts, kinds, extra = {}) => ({ accounts, links: [{ a: accounts[0].id, b: accounts[1].id, kinds, evidence: {} }], value_moved: {}, holdings: [], ...extra });

// Made-up players: one live group, one group that's already banned, one lead pair, and a directory page.
const GROUPS = [entry([alt(5, "MoonBuyer"), alt(6, "moonbuyer2")], ["place", "lookalike"]), entry([alt(7, "gone_a", true), alt(8, "gone_b", true)], ["credit", "orders"])];
const LEADS = [entry([alt(9, "quietfox"), alt(5, "MoonBuyer")], ["handoff"], { kind: "handoff" })];
const SUSPENDED = [user(10, "oldban", banned), user(7, "gone_a", banned)];
const USERS = [user(12, "newest"), user(11, "boss", { is_admin: true }), user(10, "oldban", banned), user(9, "quietfox"), user(5, "MoonBuyer")];
const input = { groups: GROUPS, leads: LEADS, suspended: SUSPENDED, users: USERS };
const shape = (sections) => sections.map((section) => [section.type, section.rows.map((row) => row.id)]);

test("Alt watch comes first, then suspended, then everyone else, each account once", () => {
  assert.deepEqual(shape(pickerSections(input)), [
    ["group", [5, 6]],
    ["leads", [9]],
    ["suspended", [10, 7, 8]],
    ["rest", [12, 11]],
  ]);
});

test("a group that's wholly banned already isn't offered as a group", () => {
  const sections = pickerSections(input);
  assert.equal(sections.filter((section) => section.type === "group").length, 1);
  const states = Object.fromEntries(sections.flatMap((section) => section.rows).map((row) => [row.id, row.state]));
  assert.equal(states[7], "banned", "the directory says it's permanent");
  assert.equal(states[8], "suspended", "only Alt watch knows this one");
  assert.equal(states[5], null);
});

test("the directory wins when Alt watch is behind on a ban", () => {
  const sections = pickerSections({ groups: [GROUPS[0]], suspended: [user(5, "MoonBuyer", banned), user(6, "moonbuyer2", banned)] });
  assert.deepEqual(shape(sections), [["suspended", [5, 6]]]);
});

test("a search keeps the order and folds Alt watch into one section", () => {
  assert.deepEqual(shape(pickerSections({ ...input, q: " MOON " })), [["alt", [5, 6]]]);
  assert.deepEqual(shape(pickerSections({ ...input, q: "#12" })), [["rest", [12]]]);
  assert.deepEqual(shape(pickerSections({ ...input, q: "o" })), [
    ["alt", [5, 6, 9]],
    ["suspended", [10, 7, 8]],
    ["rest", [11]],
  ]);
  assert.deepEqual(pickerSections({ ...input, q: "nobody" }), []);
});

test("rows carry the evidence kinds, and admins and the admin looking are marked", () => {
  const rows = pickerSections({ ...input, selfId: "12" }).flatMap((section) => section.rows);
  const row = (id) => rows.find((entry) => entry.id === id);
  assert.deepEqual(row(5).kinds, ["place", "lookalike"]);
  assert.deepEqual(row(9).kinds, ["handoff"]);
  assert.deepEqual(row(10).kinds, []);
  assert.equal(row(12).blocked, "self");
  assert.equal(row(11).blocked, "admin");
  assert.equal(row(5).blocked, null);
  assert.deepEqual(pickerSections({}), []);
});

test("Enter adds the exact name first, else the top match not picked yet, never an admin", () => {
  const search = (q, picked = []) => topRow(pickerSections({ ...input, q }), q, new Set(picked))?.id ?? null;
  assert.equal(search("moonbuyer2"), 6);
  assert.equal(search("moon"), 5);
  assert.equal(search("moon", [5]), 6);
  assert.equal(search("moon", [5, 6]), null);
  assert.equal(search("#9"), 9);
  assert.equal(search("boss"), null);
  assert.equal(search(""), null);
});

test("a pasted list splits on lines, commas and semicolons, or spaces when that's all there is", () => {
  assert.deepEqual(parseList("one, Two;three\nONE\n"), ["one", "Two", "three"]);
  assert.deepEqual(parseList("two words, three"), ["two words", "three"]);
  assert.deepEqual(parseList("#1 #2"), ["#1", "#2"]);
  assert.equal(isList("one, two"), true);
  assert.equal(isList("one\n"), false, "one copied line is still one name");
  assert.equal(isList("#22 100 #101"), true);
  assert.equal(isList("two words"), false);
  assert.equal(isList("#22"), false);
  assert.equal(isList(""), false);
});

test("typed names match accounts on screen, and no account is picked twice", () => {
  const known = [{ id: 5, username: "MoonBuyer" }];
  assert.deepEqual(picksFrom(["@moonbuyer", "#5", "77", "stranger"], known), [
    { id: 5, label: "MoonBuyer" },
    { id: 5, label: "MoonBuyer" },
    { id: 77, label: "#77" },
    { id: null, label: "stranger" },
  ]);
  const typed = addPicks([], picksFrom(["moonbuyer", "stranger", "Stranger"], []));
  assert.deepEqual(typed, [
    { id: null, label: "moonbuyer" },
    { id: null, label: "stranger" },
  ]);
  const matched = addPicks(typed, picksFrom(["moonbuyer"], known));
  assert.deepEqual(matched, [
    { id: 5, label: "MoonBuyer" },
    { id: null, label: "stranger" },
  ]);
  assert.deepEqual(pickEntries(matched), ["#5", "stranger"]);
});

test("picks that aren't the loaded case are noticed", () => {
  const picks = [
    { id: 5, label: "a" },
    { id: 6, label: "b" },
  ];
  assert.equal(picksDiffer(picks, [6, 5]), false);
  assert.equal(picksDiffer(picks, [5]), true);
  assert.equal(picksDiffer(picks, [5, 6, 7]), true);
  assert.equal(picksDiffer([picks[0], { id: null, label: "b" }], [5, 6]), true);
  assert.equal(picksDiffer([], []), false);
});

test("adding an account ticks it and leaves the unticked ones unticked", () => {
  assert.deepEqual([...carryTicks([1, 2, 3], [], new Set())], [1, 2, 3], "a first load ticks everyone");
  assert.deepEqual([...carryTicks([1, 2, 3, 4], [1, 2, 3], new Set([1, 3]))], [1, 3, 4], "2 stays unticked");
  assert.deepEqual([...carryTicks([1, 2], [1, 2], new Set([2]))], [2], "a reload changes nothing");
  assert.deepEqual([...carryTicks([8, 9], [1, 2], new Set([1]))], [8, 9], "a different case ticks everyone");
});
