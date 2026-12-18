import assert from "node:assert/strict";
import test from "node:test";
import { NEAR_SOLD_OUT_FLOAT, pickSupplyWatch, supplyMarkOf, supplyRowOf } from "./supply-watch.mjs";

const open = (symbol, held, max) => ({ symbol, held, max, forSale: max * 0.98 - held, state: "open" });
const soldOut = (symbol, held, max) => ({ symbol, held, max, forSale: 0, state: "soldOut" });
const symbols = (rows) => rows.map((row) => row.symbol);

// The market as players saw it: seven sold out at 98%, then 90%, 84%, 83%, 63% and 55% held.
const MARKET = [
  soldOut("KYO", 2058, 2100),
  soldOut("MEL", 2156, 2200),
  soldOut("SOP", 2058, 2100),
  soldOut("TSU", 2058, 2100),
  soldOut("KAN", 7742, 7900),
  soldOut("PEK", 2058, 2100),
  soldOut("MIK", 2058, 2100),
  open("AYA", 1890, 3000),
  open("CLI", 2700, 3000),
  open("AZK", 1100, 2000),
  open("INA", 2100, 2500),
  open("IRO", 3320, 4000),
];

test("the buyable talents closest to selling out come first, most held first", () => {
  assert.deepEqual(symbols(pickSupplyWatch(MARKET)).slice(0, 3), ["CLI", "INA", "IRO"]);
});

test("sold-out talents only fill the slots the close ones leave", () => {
  const picked = pickSupplyWatch(MARKET);
  assert.equal(picked.length, 5);
  assert.deepEqual(picked.slice(3).map((row) => row.state), ["soldOut", "soldOut"]);
  assert.ok(!symbols(picked).includes("AYA"), "63% held isn't close to selling out");
  assert.ok(!symbols(picked).includes("AZK"));
});

test("with five or more close to selling out, no sold-out row shows", () => {
  const close = [open("A", 950, 1000), open("B", 900, 1000), open("C", 850, 1000), open("D", 800, 1000), open("E", 760, 1000), open("F", 755, 1000)];
  const picked = pickSupplyWatch([...MARKET.filter((row) => row.state !== "open"), ...close]);
  assert.deepEqual(symbols(picked), ["A", "B", "C", "D", "E"]);
});

test("the cutoff is inclusive and rows without max shares are left out", () => {
  const atCutoff = open("CUT", NEAR_SOLD_OUT_FLOAT * 1000, 1000);
  const unlisted = { symbol: "NEW", held: 0, max: 0, forSale: 0, state: "soldOut" };
  assert.deepEqual(symbols(pickSupplyWatch([atCutoff, unlisted])), ["CUT"]);
});

test("buybacks can't be bought: they fill like sold out, ahead of it", () => {
  const buyback = { symbol: "BBK", held: 2300, max: 2100, forSale: 0, state: "buyback" };
  const picked = pickSupplyWatch([soldOut("SLD", 2058, 2100), buyback, open("CLI", 2700, 3000)]);
  assert.deepEqual(symbols(picked), ["CLI", "BBK", "SLD"]);
});

test("nothing close and nothing sold out leaves the list empty", () => {
  assert.deepEqual(pickSupplyWatch([open("LOW", 100, 1000)]), []);
});

test("market assets map to rows by their live flags", () => {
  assert.equal(supplyRowOf({ symbol: "A", circulating_supply: 10, max_supply: 100, shares_for_sale: 88, sold_out: false, trading_state: "open" }).state, "open");
  assert.equal(supplyRowOf({ symbol: "B", circulating_supply: 98, max_supply: 100, shares_for_sale: 0, sold_out: true, trading_state: "open" }).state, "soldOut");
  assert.equal(supplyRowOf({ symbol: "C", circulating_supply: 120, max_supply: 100, shares_for_sale: 0, sold_out: false, trading_state: "buyback" }).state, "buyback");
  assert.deepEqual(supplyRowOf({ symbol: "D", circulating_supply: null, max_supply: null, shares_for_sale: null }), { symbol: "D", held: 0, max: 0, forSale: 0, state: "soldOut" });
});

test("the board marks what buys can't have, and nothing else", () => {
  const asset = { symbol: "A", circulating_supply: 2058, max_supply: 2100, shares_for_sale: 0, sold_out: true, trading_state: "open" };
  assert.equal(supplyMarkOf(asset), "soldOut");
  assert.equal(supplyMarkOf({ ...asset, held_back: 40 }), "restock");
  // Less than a share coming back isn't worth waiting for (the stock page's cutoff too).
  assert.equal(supplyMarkOf({ ...asset, held_back: 0.5 }), "soldOut");
  assert.equal(supplyMarkOf({ ...asset, circulating_supply: 2300, sold_out: false, trading_state: "buyback" }), "buyback");
  // Still for sale: no mark, even with more on the way.
  assert.equal(supplyMarkOf({ ...asset, circulating_supply: 2000, shares_for_sale: 18, sold_out: false, held_back: 40 }), null);
  // No max shares yet (nothing to sell out).
  assert.equal(supplyMarkOf({ ...asset, circulating_supply: 0, max_supply: 0 }), null);
});
