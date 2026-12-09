const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");

process.env.MARKET_LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL = "100000";

const features = require("../src/features");
const supply = require("../src/services/marketSupply");
const { applySchema } = require("../src/migrations");
const trading = require("../src/services/trading");
const marketDb = require("../src/marketDb");
const marketAdmin = require("../src/services/marketAdmin");
const netWorth = require("../src/services/netWorth");

// The supply hold (services/marketSupply.js, the market-wide supply-hold flag): a sale pays as usual,
// but its shares aren't for sale again until the next tick after the sale's batch. Holds are kept by the
// tick that releases them, and a buy only gets released shares if it was placed after the release, so
// an order queued before the tick can't take them in the tick's own batch.
const databaseUrl = process.env.CHAT_TEST_DATABASE_URL;
const HOUR = 3_600_000;
const MIN = 60_000;
const iso = (ms) => new Date(ms).toISOString();

// Aqua from the rule's example: 1,400 max shares, 1,350 held, a 2% (28-share) buffer, so 22 for sale.
const aqua = (extra = {}) => ({ max_supply: "1400", circulating_supply: "1350", treasury_supply: "50", broker_buffer_pct: "0.02", trading_state: "open", supply_holds: [], ...extra });

test("the supply hold flag is market-wide", () => {
  const flag = features.list().find((row) => row.key === supply.HOLD_FLAG);
  assert.ok(flag, "there is a supply-hold flag file");
  assert.equal(flag.market, true);
  assert.throws(() => features.override({ [supply.HOLD_FLAG]: "staff" }), /never "staff"/);
});

test("the next tick after a sale's batch", () => {
  const et = (text) => new Date(text);
  // Winter (EST, UTC−5): ticks at 03, 09, 15, 21 New York time.
  assert.equal(supply.nextTickAfter(et("2026-12-09T14:50:00-05:00")).toISOString(), et("2026-12-09T15:00:00-05:00").toISOString());
  assert.equal(supply.nextTickAfter(et("2026-12-09T15:00:00-05:00")).toISOString(), et("2026-12-09T21:00:00-05:00").toISOString(), "the tick's own batch waits for the next one");
  assert.equal(supply.nextTickAfter(et("2026-12-09T21:30:00-05:00")).toISOString(), et("2026-12-10T03:00:00-05:00").toISOString());
  assert.equal(supply.nextTickAfter(et("2026-12-10T03:00:00-05:00")).toISOString(), et("2026-12-10T09:00:00-05:00").toISOString());
  // Summer (EDT, UTC−4).
  assert.equal(supply.nextTickAfter(et("2026-07-01T08:59:59-04:00")).toISOString(), et("2026-07-01T09:00:00-04:00").toISOString());
});

test("a sale's shares wait for the next tick (the rule's example)", (t) => {
  t.after(features.override({ [supply.HOLD_FLAG]: "on" }));
  const tick = Date.parse("2026-12-09T15:00:00-05:00");
  const before = aqua();
  assert.equal(supply.sharesForSale(before), 22);

  // Player A sells 150 in the 14:50 batch: paid now, the shares come back at 15:00.
  const holds = supply.holdsAfterFill(before, { delta: -150, soldAt: tick - 10 * MIN, now: tick - 10 * MIN });
  assert.deepEqual(holds, [{ at: iso(tick), shares: 150 }]);
  const after = aqua({ circulating_supply: "1200", treasury_supply: "200", supply_holds: holds });
  assert.equal(supply.sharesForSale(after, tick - 10 * MIN), 22, "the 150 can't be bought before the tick");
  assert.equal(supply.sharesForSale(after, tick), 22, "nor by an order in the tick's own batch (placed before it)");
  assert.equal(supply.sharesForSale(after, tick + 10 * MIN), 172, "an order placed after the tick gets them");
  assert.deepEqual(supply.holdView(after, tick - 5 * MIN), { held_back: 150, held_back_until: iso(tick) });
  assert.deepEqual(supply.holdView(after, tick + 1), { held_back: 0, held_back_until: null });

  // More sales before the tick join the same hold; one in the tick's batch waits for the next tick,
  // and never pushes back what was already waiting. So does a 14:50 sale whose batch ran late, past
  // the tick.
  const more = supply.holdsAfterFill(after, { delta: -10, soldAt: tick - 10 * MIN, now: tick - 10 * MIN + 5_000 });
  assert.deepEqual(more, [{ at: iso(tick), shares: 160 }]);
  const late = supply.holdsAfterFill(after, { delta: -10, soldAt: tick - 10 * MIN, now: tick + 60_000 });
  assert.deepEqual(late, [
    { at: iso(tick), shares: 150 },
    { at: iso(tick + 6 * HOUR), shares: 10 },
  ]);
  const atTick = supply.holdsAfterFill(after, { delta: -1, soldAt: tick, now: tick + 90_000 });
  assert.deepEqual(atTick, [
    { at: iso(tick), shares: 150 },
    { at: iso(tick + 6 * HOUR), shares: 1 },
  ]);
  const both = aqua({ circulating_supply: "1199", treasury_supply: "201", supply_holds: atTick });
  assert.equal(supply.sharesForSale(both, tick), 22, "the tick's batch: both holds still apply");
  assert.equal(supply.sharesForSale(both, tick + 10 * MIN), 172, "the next batch: only the newest sale is held");

  // A buy leaves the holds be; holds a full tick window old are dropped when a sale writes the list.
  assert.deepEqual(supply.holdsAfterFill(after, { delta: 5, soldAt: tick, now: tick }), holds);
  assert.deepEqual(supply.holdsAfterFill(after, { delta: -1, soldAt: tick + 7 * HOUR, now: tick + 7 * HOUR }), [{ at: iso(tick + 12 * HOUR), shares: 1 }]);
});

test("only what a sale gives the broker is held", (t) => {
  t.after(features.override({ [supply.HOLD_FLAG]: "on" }));
  const tick = Date.parse("2026-12-09T15:00:00-05:00");
  // 30 over the max (a buyback, or a cut max): a 50-share sale adds 20 to the broker's shares.
  const over = aqua({ circulating_supply: "1430", treasury_supply: "0", trading_state: "buyback" });
  assert.deepEqual(supply.holdsAfterFill(over, { delta: -50, soldAt: tick - MIN, now: tick - MIN }), [{ at: iso(tick), shares: 20 }]);
  assert.deepEqual(supply.holdsAfterFill(over, { delta: -30, soldAt: tick - MIN, now: tick - MIN }), [], "a sale that only gets it back under the max holds nothing");
  // Fractional shares keep micro-share precision.
  assert.deepEqual(supply.holdsAfterFill(aqua(), { delta: -0.125, soldAt: tick - MIN, now: tick - MIN }), [{ at: iso(tick), shares: 0.125 }]);
  // Whatever the max does afterward, for sale never goes below zero.
  assert.equal(supply.sharesForSale(aqua({ treasury_supply: "10", supply_holds: [{ at: iso(tick), shares: 150 }] }), tick - MIN), 0);
});

test("with the flag off, sales hold nothing and held shares are for sale", (t) => {
  t.after(features.override({ [supply.HOLD_FLAG]: "off" }));
  const tick = Date.parse("2026-12-09T15:00:00-05:00");
  assert.deepEqual(supply.holdsAfterFill(aqua(), { delta: -150, soldAt: tick - MIN, now: tick - MIN }), []);
  const held = aqua({ circulating_supply: "1200", treasury_supply: "200", supply_holds: [{ at: iso(tick), shares: 150 }] });
  assert.equal(supply.sharesForSale(held, tick - MIN), 172);
  assert.deepEqual(supply.holdView(held, tick - MIN), { held_back: 0, held_back_until: null });
});

test("held shares through the real order paths", { skip: !databaseUrl, timeout: 180_000 }, async (t) => {
  t.after(features.override({ [supply.HOLD_FLAG]: "on", "market-package": "off" }));
  const target = new URL(databaseUrl);
  assert.ok(["127.0.0.1", "localhost"].includes(target.hostname));
  assert.equal(target.pathname, "/nasfaq_chat_test");
  const admin = new Pool({ connectionString: databaseUrl });
  try {
    await admin.query("DROP DATABASE IF EXISTS nasfaq_supply_hold_test WITH (FORCE)");
    await admin.query("CREATE DATABASE nasfaq_supply_hold_test");
  } finally {
    await admin.end();
  }
  target.pathname = "/nasfaq_supply_hold_test";
  const pool = new Pool({ connectionString: target.href });
  t.after(async () => {
    await require("../src/services/achievements").tradeFillsIdle();
    await new Promise((resolve) => setTimeout(resolve, 2300));
    await pool.end();
  });
  const { log, warn } = console;
  console.log = () => {};
  console.warn = () => {};
  try {
    await applySchema(pool);
  } finally {
    console.log = log;
    console.warn = warn;
  }

  // Two identical stocks: the batch fills one, the row-at-a-time path (executeOrder) the other.
  await pool.query(`INSERT INTO market.market_runtime_state (state_key, trading_status) VALUES ('primary', 'open') ON CONFLICT (state_key) DO UPDATE SET trading_status = 'open'`);
  await pool.query(`INSERT INTO yt.youtube_channels (youtube_channel_id, name_short) VALUES ('UCaqua', 'Aqua'), ('UCaqub', 'Aqub')`);
  const { rows: stockRows } = await pool.query(
    `INSERT INTO market.market_assets (youtube_channel_id, symbol, display_name, status, max_supply, circulating_supply, treasury_supply, broker_buffer_pct, liquidity_depth, spread_bps, current_fair_value, current_fair_value_raw, current_mid_price)
     VALUES ('UCaqua', 'AQA', 'Aqua A', 'active', 1400, 1350, 50, 0.02, 1000000, 150, 10, 10, 10),
            ('UCaqub', 'AQB', 'Aqua B', 'active', 1400, 1350, 50, 0.02, 1000000, 150, 10, 10, 10)
     RETURNING id, symbol`
  );
  const stockId = Object.fromEntries(stockRows.map((row) => [row.symbol, Number(row.id)]));
  const player = async (name, cash) => {
    const { rows } = await pool.query(
      `INSERT INTO market.users (username, username_normalized, email, email_verified, password_hash, password_salt, password_params_json)
       VALUES ($1, $1, $1 || '@example.test', true, 'x', 'x', '{}') RETURNING id`,
      [name]
    );
    await pool.query(`INSERT INTO market.portfolio_cash_balances (user_id, cash_balance) VALUES ($1, $2)`, [rows[0].id, cash]);
    return Number(rows[0].id);
  };
  const seller = await player("seller", 0);
  const holder = await player("holder", 0);
  const alt = await player("alt", 100000);
  for (const id of Object.values(stockId)) {
    await pool.query(`INSERT INTO market.portfolio_holdings (user_id, asset_id, quantity, avg_cost_basis) VALUES ($1, $3, 150, 10), ($2, $3, 1200, 10)`, [seller, holder, id]);
  }

  const tick = supply.nextTickAfter(new Date()).getTime();
  const stock = async (symbol) => (await pool.query(`SELECT circulating_supply::float8 AS held, treasury_supply::float8 AS treasury, supply_holds FROM market.market_assets WHERE symbol = $1`, [symbol])).rows[0];
  const filled = async (orderId) => Number((await pool.query(`SELECT COALESCE(SUM(quantity), 0) AS q FROM market.trade_fills WHERE order_id = $1`, [orderId])).rows[0].q);
  // Queue through the real path, placed a minute before the batch under test (so it lands in it).
  const queue = async (userId, symbol, side, quantity, slot) => {
    t.mock.timers.enable({ apis: ["Date"], now: slot - MIN });
    let order;
    try {
      order = await trading.submitLiveOrder(pool, { userId, symbol, side, quantity });
    } finally {
      t.mock.timers.reset();
    }
    assert.equal(Date.parse(order.execute_after), slot, "it lands in the batch under test");
    return order.order_id;
  };
  const due = async (slot) => (await pool.query(`SELECT id FROM market.trade_orders WHERE status = 'pending' AND execute_after <= $1 ORDER BY execute_after, id`, [iso(slot)])).rows.map((row) => Number(row.id));
  // The batched settlement, or each due order through executeOrder in queue order (the fallback path).
  const settle = async (symbol, slot) => {
    if (symbol === "AQA") return trading.processDueLiveOrders(pool, { now: new Date(slot + 5_000) });
    for (const id of await due(slot)) await trading.executeOrder(pool, { existingOrderId: id });
    return null;
  };

  const ids = {};
  for (const symbol of ["AQA", "AQB"]) {
    // 14:50-ish: the seller sells all 150.
    ids[`${symbol}:sell`] = await queue(seller, symbol, "sell", 150, tick - 10 * MIN);
    await settle(symbol, tick - 10 * MIN);
    const sold = await stock(symbol);
    assert.equal(sold.held, 1200, `${symbol}: the sale filled`);
    assert.equal(sold.treasury, 200);
    assert.deepEqual(sold.supply_holds, [{ at: iso(tick), shares: 150 }], `${symbol}: held until the tick`);
  }

  // What the stock page shows before the tick.
  const page = await marketDb.getAssetBySymbol(pool, "AQA");
  assert.equal(page.shares_for_sale, 22);
  assert.equal(page.held_back, 150);
  assert.equal(page.held_back_until, iso(tick));
  assert.equal(page.supply_holds, undefined, "the raw list stays out of the payload");
  // The seller's net worth is the Cash the sale paid; the held shares are nobody's, so nothing counts them.
  const worth = await netWorth.getCurrentNetWorth(pool, seller);
  assert.ok(worth.cash_balance > 1400, `the seller was paid at once (${worth.cash_balance})`);
  assert.equal(worth.total_market_value, 0, "and holds nothing");

  for (const symbol of ["AQA", "AQB"]) {
    // The tick's own batch: a 1-share sale lands first, then the alt's buy of 150 queued before the
    // tick. The buy only gets the 22 that were never held.
    ids[`${symbol}:small`] = await queue(holder, symbol, "sell", 1, tick);
    ids[`${symbol}:early`] = await queue(alt, symbol, "buy", 150, tick);
    await settle(symbol, tick);
    assert.equal(await filled(ids[`${symbol}:early`]), 22, `${symbol}: an order placed before the tick can't take held shares`);
    const atTick = await stock(symbol);
    assert.deepEqual(
      atTick.supply_holds,
      [
        { at: iso(tick), shares: 150 },
        { at: iso(tick + 6 * HOUR), shares: 1 },
      ],
      `${symbol}: the tick's sale waits for the next tick and doesn't move the first hold`
    );
  }

  // Placed after the tick: its batch is ten minutes later, and the 150 are its to take.
  const pageAfter = supply.supplyView(await stock("AQA").then((row) => ({ ...row, max_supply: 1400, circulating_supply: row.held, treasury_supply: row.treasury, broker_buffer_pct: 0.02 })), null, new Date(tick + MIN));
  assert.equal(pageAfter.shares_for_sale, 150, "after the tick, only the newest sale is held");
  assert.equal(pageAfter.held_back, 1);
  for (const symbol of ["AQA", "AQB"]) {
    ids[`${symbol}:late`] = await queue(alt, symbol, "buy", 150, tick + 10 * MIN);
    await settle(symbol, tick + 10 * MIN);
    assert.equal(await filled(ids[`${symbol}:late`]), 150, `${symbol}: an order placed after the tick gets the released shares`);
  }

  // Both fill paths agree on every share and every hold.
  const [a, b] = [await stock("AQA"), await stock("AQB")];
  assert.deepEqual(b, a, "executeOrder and the batch leave the same supply");
  for (const key of ["sell", "small", "early", "late"]) assert.equal(await filled(ids[`AQB:${key}`]), await filled(ids[`AQA:${key}`]), key);

  // Players' holdings still add up to what the stock says is held, and held + broker = max.
  const { rows: checks } = await pool.query(`
    SELECT a.symbol, a.circulating_supply::float8 AS held, a.treasury_supply::float8 AS treasury, a.max_supply::float8 AS max,
           COALESCE((SELECT SUM(h.quantity) FROM market.portfolio_holdings h WHERE h.asset_id = a.id), 0)::float8 AS holdings
    FROM market.market_assets a ORDER BY a.symbol
  `);
  for (const row of checks) {
    assert.equal(row.holdings, row.held, `${row.symbol}: holdings match`);
    assert.equal(row.held + row.treasury, row.max, `${row.symbol}: held + broker = max`);
  }

  // With the flag off, a sale holds nothing and held shares are for sale at once.
  const restore = features.override({ [supply.HOLD_FLAG]: "off" });
  try {
    const off = await queue(holder, "AQA", "sell", 5, tick + 20 * MIN);
    await settle("AQA", tick + 20 * MIN);
    assert.equal(await filled(off), 5);
    const offRow = await stock("AQA");
    assert.deepEqual(offRow.supply_holds, [{ at: iso(tick), shares: 150 }, { at: iso(tick + 6 * HOUR), shares: 1 }], "no new hold");
    const offPage = await marketDb.getAssetBySymbol(pool, "AQA");
    assert.equal(offPage.shares_for_sale, offRow.treasury - 28, "every held share is for sale");
    assert.equal(offPage.held_back, 0);
  } finally {
    restore();
  }

  // A market reset clears every hold.
  await marketAdmin.resetMarketState(pool, { allowed: true });
  for (const symbol of ["AQA", "AQB"]) assert.deepEqual((await stock(symbol)).supply_holds, [], `${symbol}: reset`);
});
