// Shares and buybacks (docs/market/core-market.md, BBB's "Volume" section).
//
// max_supply          weekly, from subscribers (weeklyEvaluation.js)
// circulating_supply  shares players hold (kept in step by every fill, buyback and forced buyback)
// treasury_supply     max_supply − held, floored at 0: the broker's shares
// broker buffer       broker_buffer_pct × max_supply of the broker's shares that are never sold
// held back           shares players sold since the last tick (supply_holds): the broker's, not for sale yet
// for sale            treasury_supply − buffer − held back: what buys can take. Zero means sold out.
//
// The supply hold (features/supply-hold.json, market-wide): a sale pays the seller as usual, but the
// shares it gives back aren't for sale again until the next tick (Open, Lunch, Late, Overnight), so
// selling and buying straight back on another account doesn't work as a transfer. supply_holds lists
// them by the tick that releases them, [{ at, shares }]: a sale in the 14:50 batch is held until the
// 15:00 tick, one in the 15:00 batch until 21:00 (nextTickAfter the sale's batch). A buy may take held
// shares only if it was placed after they were released: an order whose batch is at or before `at` was
// placed before that tick, so nobody can queue ahead of the release. Only what a sale added to the
// broker's shares is held (a sale while the stock is over its max adds nothing). Held shares stay in
// treasury_supply and only sharesForSale leaves them out, so shares held by players, net worth, market
// cap and the weekly evaluation never count them. The hold follows the tick clock, not the tick's own
// run, so a frozen, new or unticked stock gets its shares back on time too.
//
// A stock in a buyback (trading_state = 'buyback') is frozen: no buys, no ticks, the price stays put,
// and sells fill at the broker's buyback price (120% of the frozen price, 10 points less per day,
// floored at 50%) for the shares still over the max, and only on shares the seller held before the
// last tick ahead of the buyback (offerCutoffBefore). Everything else sells at the frozen price.

const features = require("../features");

function envNumber(name, fallback) {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const HOLD_FLAG = "supply-hold";
/** Holds whose tick is this long past are dropped when a sale writes the list (no order is that late). */
const HOLD_KEEP_MS = 6 * 3_600_000;

/** Base rates are priced against this many shares, whatever a stock's max shares are this week. */
const REFERENCE_SUPPLY = Math.max(1, envNumber("MARKET_PRICE_REFERENCE_SUPPLY", 10_000));
const BUYBACK_START = envNumber("MARKET_BUYBACK_START", 1.2);
const BUYBACK_DAILY_STEP = envNumber("MARKET_BUYBACK_DAILY_STEP", 0.1);
const BUYBACK_FLOOR = envNumber("MARKET_BUYBACK_FLOOR", 0.5);
const DAY_MS = 86_400_000;

function toNumber(value, fallback = 0) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function bufferShares(asset) {
  return Math.max(0, toNumber(asset.broker_buffer_pct, 0.02)) * Math.max(0, toNumber(asset.max_supply, 0));
}

/** Whether sold shares wait for the next tick (the same for everyone: a market-wide flag). */
const holdOn = () => features.marketOn(HOLD_FLAG);

const timeOf = (value) => (value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value));

/** A stock's holds, [{ at (ms), shares }] oldest first, from its supply_holds column (jsonb or text). */
function holdsOf(asset) {
  let list = asset?.supply_holds ?? [];
  if (typeof list === "string") {
    try {
      list = JSON.parse(list);
    } catch {
      list = [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .map((hold) => ({ at: timeOf(hold?.at), shares: toNumber(hold?.shares, 0) }))
    .filter((hold) => Number.isFinite(hold.at) && hold.shares > 0)
    .sort((a, b) => a.at - b.at);
}

/**
 * Held shares an order can't take: those released at or after `at`, the order's batch time (an order
 * filling now: now). 0 while the hold is off.
 */
function heldBackAt(asset, at = new Date()) {
  if (!holdOn()) return 0;
  const time = timeOf(at);
  return holdsOf(asset).reduce((sum, hold) => (hold.at >= time ? sum + hold.shares : sum), 0);
}

/**
 * Shares a buy can take (0 = sold out): for an order in the batch at `at`, or one filling now. Callers
 * that read the stock without its supply_holds (the bailout's cheapest share, the settlement report)
 * count held shares as for sale, which they are within hours.
 */
function sharesForSale(asset, at = new Date()) {
  if (asset.trading_state === "buyback") return 0;
  return Math.max(0, toNumber(asset.treasury_supply, 0) - bufferShares(asset) - heldBackAt(asset, at));
}

/** The broker's shares with `held` players holding: max − held, floored at 0 (moveShares's arithmetic). */
function treasuryFor(asset, held) {
  return Math.max(0, toNumber(asset.max_supply, 0) - Math.max(0, held));
}

/**
 * The stock's holds after a fill that moves `delta` shares to players (− for a sale) in the batch at
 * `soldAt`, filling at `now`, as the supply_holds column stores them. A sale holds what it added to the
 * broker's shares until the next tick after its batch, or after the fill if that came later (a batch
 * that ran late, past a tick, still holds until the next one); holds a full tick window past `now` are
 * dropped. Both fill paths (executeOrder, planLiveOrderChunk) call this with the same numbers, so they
 * write the same list.
 */
function holdsAfterFill(asset, { delta, soldAt, now = new Date() }) {
  const keepFrom = timeOf(now) - HOLD_KEEP_MS;
  const list = holdsOf(asset).filter((hold) => hold.at > keepFrom);
  if (holdOn() && delta < 0) {
    const held = toNumber(asset.circulating_supply, 0);
    const added = Math.round((treasuryFor(asset, held + delta) - treasuryFor(asset, held)) * 1e6) / 1e6;
    if (added > 0) {
      const at = nextTickAfter(Math.max(timeOf(soldAt), timeOf(now))).getTime();
      const same = list.find((hold) => hold.at === at);
      if (same) same.shares = Math.round((same.shares + added) * 1e6) / 1e6;
      else list.push({ at, shares: added });
    }
  }
  return list.sort((a, b) => a.at - b.at).map((hold) => ({ at: new Date(hold.at).toISOString(), shares: hold.shares }));
}

/**
 * What the site shows about held shares to someone placing an order now: how many of the shares for sale
 * are waiting (held_back, only what will actually go on sale) and the tick they come back at.
 */
function holdView(asset, now = new Date()) {
  if (!holdOn() || asset.trading_state === "buyback") return { held_back: 0, held_back_until: null };
  const time = timeOf(now);
  const waiting = holdsOf(asset).filter((hold) => hold.at >= time);
  const unheld = Math.max(0, toNumber(asset.treasury_supply, 0) - bufferShares(asset));
  const heldBack = Math.max(0, unheld - sharesForSale(asset, now));
  return { held_back: heldBack, held_back_until: heldBack > 0 && waiting.length ? new Date(waiting[0].at).toISOString() : null };
}

/** The broker's buyback price as a multiple of the frozen price, at `now`. */
function buybackMultiplier(startedAt, now = new Date()) {
  const started = new Date(startedAt).getTime();
  const days = Number.isFinite(started) ? Math.max(0, Math.floor((now.getTime() - started) / DAY_MS)) : 0;
  return Math.max(BUYBACK_FLOOR, BUYBACK_START - BUYBACK_DAILY_STEP * days);
}

function buybackPrice(buyback, now = new Date()) {
  return toNumber(buyback.frozen_price, 0) * buybackMultiplier(buyback.started_at, now);
}

/**
 * A sell into a buyback: how many of its shares get the broker's offer and the price per share. The
 * offer goes to the shares still over the max (first come, first served) and only to the seller's
 * `eligible` shares (offerSharesFor); the rest fill at the frozen price, so selling out and buying
 * back at the Open isn't free money and nor is buying on Friday to sell into Saturday's offer.
 */
function buybackFill(asset, buyback, quantity, now = new Date(), eligible = Infinity) {
  const over = Math.max(0, toNumber(asset.circulating_supply, 0) - toNumber(asset.max_supply, 0));
  const frozen = toNumber(buyback.frozen_price, 0);
  if (!(quantity > 0)) return { price: frozen, atOffer: 0 };
  const atOffer = Math.max(0, Math.min(quantity, over, eligible));
  return { price: (atOffer * buybackPrice(buyback, now) + (quantity - atOffer) * frozen) / quantity, atOffer };
}

function buybackFillPrice(asset, buyback, quantity, now = new Date(), eligible = Infinity) {
  return buybackFill(asset, buyback, quantity, now, eligible).price;
}

/**
 * The seller's shares that can still get the offer: what they hold less what they added after the
 * cutoff (`late`, market.asset_buyback_late_shares). Buys are refused while frozen, so a holding only
 * shrinks and the late shares are the last to go.
 */
function offerSharesFor(held, late = 0) {
  return Math.max(0, toNumber(held, 0) - toNumber(late, 0));
}

/** The tick hours in New York (Open, Lunch, Late, Overnight: marketAdjustments.INTERVALS). */
const TICK_HOURS_ET = [3, 9, 15, 21];

function etHour(at) {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", hourCycle: "h23" }).format(at)) % 24;
}

/**
 * The last tick strictly before `at`: shares held then are the ones the offer pays on. Friday's
 * Late tick (21:00 ET) for the Saturday 00:00 evaluation, in EDT and EST alike (New York's offset is
 * whole hours, so the ticks fall on the UTC hour).
 */
function offerCutoffBefore(at) {
  const time = new Date(at).getTime();
  let hour = Math.floor(time / 3_600_000) * 3_600_000;
  if (hour === time) hour -= 3_600_000;
  for (let step = 0; step < 12; step++, hour -= 3_600_000) {
    if (TICK_HOURS_ET.includes(etHour(new Date(hour)))) return new Date(hour);
  }
  return new Date(hour);
}

/**
 * The first tick strictly after `at`: when shares sold in the batch at `at` go back on sale. The 15:00
 * batch's sales wait for 21:00, not for the 15:00 tick to finish landing.
 */
function nextTickAfter(at) {
  let hour = Math.floor(timeOf(at) / 3_600_000) * 3_600_000 + 3_600_000;
  for (let step = 0; step < 12; step++, hour += 3_600_000) {
    if (TICK_HOURS_ET.includes(etHour(new Date(hour)))) return new Date(hour);
  }
  return new Date(hour);
}

/** Each seller's late shares in a buyback, Map user id → number. */
async function lateSharesFor(client, buybackId, userIds) {
  const late = new Map();
  if (!buybackId || !userIds.length) return late;
  const { rows } = await client.query(
    `SELECT user_id, late_shares FROM market.asset_buyback_late_shares WHERE buyback_id = $1 AND user_id = ANY($2::bigint[])`,
    [buybackId, userIds]
  );
  for (const row of rows) late.set(Number(row.user_id), toNumber(row.late_shares, 0));
  return late;
}

/** When the buyback price next drops, or null at the floor. */
function nextBuybackStepAt(buyback, now = new Date()) {
  if (buybackMultiplier(buyback.started_at, now) <= BUYBACK_FLOOR) return null;
  const started = new Date(buyback.started_at).getTime();
  const days = Math.floor((now.getTime() - started) / DAY_MS) + 1;
  return new Date(started + days * DAY_MS);
}

async function getActiveBuyback(client, assetId, { lock = false } = {}) {
  const { rows } = await client.query(
    `SELECT * FROM market.asset_buybacks WHERE asset_id = $1 AND status = 'active' ${lock ? "FOR UPDATE" : ""} LIMIT 1`,
    [assetId]
  );
  return rows[0] || null;
}

/** Shares players hold, from the holdings themselves. */
async function heldShares(client, assetId) {
  const { rows } = await client.query(`SELECT COALESCE(SUM(quantity), 0) AS held FROM market.portfolio_holdings WHERE asset_id = $1`, [assetId]);
  return toNumber(rows[0]?.held, 0);
}

/** Writes circulating/treasury for a new held count (treasury = max − held, floored at 0). */
async function setHeld(client, assetId, held) {
  await client.query(
    `
    UPDATE market.market_assets
    SET circulating_supply = GREATEST($2::numeric, 0),
        treasury_supply = GREATEST(max_supply - GREATEST($2::numeric, 0), 0),
        updated_at = now()
    WHERE id = $1
  `,
    [assetId, held]
  );
}

/** Moves `delta` shares between the broker and players (+ = players bought); `holds` (holdsAfterFill) replaces supply_holds. */
async function moveShares(client, assetId, delta, holds = null) {
  await client.query(
    `
    UPDATE market.market_assets
    SET circulating_supply = GREATEST(circulating_supply + $2::numeric, 0),
        treasury_supply = GREATEST(max_supply - GREATEST(circulating_supply + $2::numeric, 0), 0),
        supply_holds = COALESCE($3::jsonb, supply_holds),
        updated_at = now()
    WHERE id = $1
  `,
    [assetId, delta, holds ? JSON.stringify(holds) : null]
  );
}

/** Public view of a stock's supply (added to asset payloads). */
function supplyView(asset, buyback = null, now = new Date()) {
  const max = toNumber(asset.max_supply, 0);
  const held = toNumber(asset.circulating_supply, 0);
  const forSale = sharesForSale(asset, now);
  const view = {
    trading_state: asset.trading_state || "open",
    shares_for_sale: forSale,
    broker_buffer: bufferShares(asset),
    sold_out: (asset.trading_state || "open") === "open" && forSale <= 0,
    held_pct_of_max: max > 0 ? held / max : null,
    // Sold shares waiting for the next tick: how many go back on sale then, and when.
    ...holdView(asset, now),
    buyback: null,
  };
  if (buyback) {
    view.buyback = {
      started_at: buyback.started_at,
      frozen_price: toNumber(buyback.frozen_price, 0),
      target_max_supply: toNumber(buyback.target_max_supply, 0),
      price: buybackPrice(buyback, now),
      multiplier: buybackMultiplier(buyback.started_at, now),
      next_step_at: nextBuybackStepAt(buyback, now),
      // The schedule, so a page can draw every day's offer (start − step × days, never under the floor).
      start: BUYBACK_START,
      daily_step: BUYBACK_DAILY_STEP,
      floor: BUYBACK_FLOOR,
      shares_bought: toNumber(buyback.shares_bought, 0),
      shares_over: Math.max(0, held - toNumber(asset.max_supply, 0)),
    };
  }
  return view;
}

module.exports = {
  REFERENCE_SUPPLY,
  BUYBACK_START,
  BUYBACK_DAILY_STEP,
  BUYBACK_FLOOR,
  HOLD_FLAG,
  bufferShares,
  holdOn,
  holdsOf,
  heldBackAt,
  sharesForSale,
  holdsAfterFill,
  holdView,
  nextTickAfter,
  buybackMultiplier,
  buybackPrice,
  buybackFill,
  buybackFillPrice,
  offerSharesFor,
  offerCutoffBefore,
  lateSharesFor,
  nextBuybackStepAt,
  getActiveBuyback,
  heldShares,
  setHeld,
  moveShares,
  supplyView,
};
