// The front page's Supply watch: the talents players can still buy that are closest to selling out,
// topped up with sold-out ones (and buybacks) only when too few are close. It reads the live market
// list, so its numbers match the market table's FLOAT column. Plain JavaScript so `npm test` can run
// it without a build (supply-watch.test.mjs).

/** From this share of max shares held (the FLOAT column), a talent that can still be bought counts as close to selling out. */
export const NEAR_SOLD_OUT_FLOAT = 0.75;

/**
 * @typedef {{ symbol: string; held: number; max: number; forSale: number; state: "open" | "soldOut" | "buyback" }} SupplyRow
 * @typedef {{ symbol: string; circulating_supply?: number | null; max_supply?: number | null; shares_for_sale?: number | null; sold_out?: boolean; trading_state?: string | null }} SupplyAsset
 */

const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : 0);

/** A market asset as a supply row: frozen for a buyback, sold out (nothing left for buys), or open. */
export function supplyRowOf(/** @type {SupplyAsset} */ asset) {
  const forSale = num(asset.shares_for_sale);
  const state = asset.trading_state === "buyback" ? "buyback" : asset.sold_out || forSale <= 0 ? "soldOut" : "open";
  return /** @type {SupplyRow} */ ({ symbol: asset.symbol, held: num(asset.circulating_supply), max: num(asset.max_supply), forSale, state });
}

/**
 * The mark a stock gets on the market floor's board when buys can't have any: frozen for a buyback,
 * sold out, or sold out with shares players sold coming back at the next tick (held_back, the supply
 * hold). Null when it can be bought, held-back shares or not: the mark is about what you can't buy.
 * The state is supplyRowOf's, so the board and Supply watch always agree. Pass the asset through
 * releaseHeldBack first, so shares whose tick has passed count as for sale.
 * @param {SupplyAsset & { held_back?: number | null }} asset
 * @returns {"soldOut" | "restock" | "buyback" | null}
 */
export function supplyMarkOf(asset) {
  const { state, max } = supplyRowOf(asset);
  if (state === "open" || !(max > 0)) return null;
  if (state === "buyback") return "buyback";
  return num(asset.held_back) >= 1 ? "restock" : "soldOut";
}

const floatOf = (/** @type {SupplyRow} */ row) => row.held / row.max;

/**
 * Up to `limit` rows: buyable talents at or over NEAR_SOLD_OUT_FLOAT, most held first; then, only for
 * the slots those leave, the ones that can't be bought (buybacks first, then sold out). Talents with
 * no max shares are left out.
 * @param {SupplyRow[]} rows
 * @returns {SupplyRow[]}
 */
export function pickSupplyWatch(rows, limit = 5) {
  const listed = rows.filter((row) => row.max > 0);
  const near = listed
    .filter((row) => row.state === "open" && floatOf(row) >= NEAR_SOLD_OUT_FLOAT)
    .sort((a, b) => floatOf(b) - floatOf(a) || a.forSale - b.forSale || a.symbol.localeCompare(b.symbol));
  const closed = listed
    .filter((row) => row.state !== "open")
    .sort((a, b) => Number(b.state === "buyback") - Number(a.state === "buyback") || floatOf(b) - floatOf(a) || a.symbol.localeCompare(b.symbol));
  return [...near, ...closed].slice(0, limit);
}
