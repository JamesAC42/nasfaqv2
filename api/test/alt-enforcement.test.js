const test = require("node:test");
const assert = require("node:assert/strict");
const { Pool } = require("pg");

const features = require("../src/features");
const supply = require("../src/services/marketSupply");
const enforcement = require("../src/services/altEnforcement");
const trading = require("../src/services/trading");
const { applySchema } = require("../src/migrations");

// Enforcement (services/altEnforcement.js): an admin's list of accounts is banned in one press, their
// queued orders cancelled and their shares taken back for the market, held until the next tick like
// shares a player sold.
const databaseUrl = process.env.CHAT_TEST_DATABASE_URL;
const MIN = 60_000;

test("a pasted list splits into ids and usernames, without repeats", () => {
  assert.deepEqual(enforcement.parseAccountList("Alpha, #12 beta\n@Gamma 12 alpha;;"), [
    { kind: "name", value: "alpha", raw: "Alpha" },
    { kind: "id", value: 12, raw: "#12" },
    { kind: "name", value: "beta", raw: "beta" },
    { kind: "name", value: "gamma", raw: "Gamma" },
  ]);
  assert.deepEqual(enforcement.parseAccountList(["7", " #8 ", ""]).map((entry) => entry.value), [7, 8]);
  assert.equal(enforcement.confirmPhrase(25), "BAN 25");
});

test("released shares wait for the next tick, like a sale's", (t) => {
  t.after(features.override({ [supply.HOLD_FLAG]: "on" }));
  const now = new Date("2026-12-09T14:20:00-05:00");
  const tick = supply.nextTickAfter(now);
  // 1,400 max, 1,350 held, a 28-share buffer: 22 for sale. Taking back 500 puts them on sale at 15:00.
  const stock = { max_supply: "1400", circulating_supply: "1350", treasury_supply: "50", broker_buffer_pct: "0.02", trading_state: "open", supply_holds: [] };
  const plan = enforcement.releasePlan(stock, 500, now);
  assert.equal(plan.heldAfter, 850);
  assert.deepEqual(plan.holds, [{ at: tick.toISOString(), shares: 500 }]);
  assert.equal(plan.releaseAt.toISOString(), tick.toISOString());
  assert.equal(plan.forSaleNow, 22);
  assert.equal(plan.forSaleAfter, 522);

  // A stock over its max (a buyback): only what drops under the max goes back to the broker.
  const over = { ...stock, circulating_supply: "1500", treasury_supply: "0", trading_state: "buyback" };
  assert.deepEqual(enforcement.releasePlan(over, 50, now).holds, []);
  assert.deepEqual(enforcement.releasePlan(over, 150, now).holds, [{ at: tick.toISOString(), shares: 50 }]);

  // With the hold off they're for sale at once.
  const restore = features.override({ [supply.HOLD_FLAG]: "off" });
  try {
    const off = enforcement.releasePlan(stock, 500, now);
    assert.deepEqual(off.holds, []);
    assert.equal(off.releaseAt.toISOString(), now.toISOString());
    assert.equal(off.forSaleAfter, 522);
  } finally {
    restore();
  }
});

test("enforcement end to end", { skip: !databaseUrl, timeout: 180_000 }, async (t) => {
  t.after(features.override({ [supply.HOLD_FLAG]: "on", "market-package": "off" }));
  const target = new URL(databaseUrl);
  assert.ok(["127.0.0.1", "localhost"].includes(target.hostname));
  assert.equal(target.pathname, "/nasfaq_chat_test");
  const admin = new Pool({ connectionString: databaseUrl });
  try {
    await admin.query("DROP DATABASE IF EXISTS nasfaq_enforcement_test WITH (FORCE)");
    await admin.query("CREATE DATABASE nasfaq_enforcement_test");
  } finally {
    await admin.end();
  }
  target.pathname = "/nasfaq_enforcement_test";
  const pool = new Pool({ connectionString: target.href });
  t.after(async () => {
    await require("../src/services/achievements").tradeFillsIdle();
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

  await pool.query(`INSERT INTO market.market_runtime_state (state_key, trading_status) VALUES ('primary', 'open') ON CONFLICT (state_key) DO UPDATE SET trading_status = 'open'`);
  await pool.query(`INSERT INTO yt.youtube_channels (youtube_channel_id, name_short) VALUES ('UCaqua', 'Aqua'), ('UCfrzn', 'Frozen')`);
  // AQA is open; FRZ is in a buyback, 100 shares over its max.
  const { rows: stockRows } = await pool.query(
    `INSERT INTO market.market_assets (youtube_channel_id, symbol, display_name, status, max_supply, circulating_supply, treasury_supply, broker_buffer_pct, liquidity_depth, spread_bps, current_fair_value, current_fair_value_raw, current_mid_price, trading_state)
     VALUES ('UCaqua', 'AQA', 'Aqua A', 'active', 1400, 1300, 100, 0.02, 1000000, 150, 10, 10, 10, 'open'),
            ('UCfrzn', 'FRZ', 'Frozen', 'active', 1400, 1500, 0, 0.02, 1000000, 150, 20, 20, 20, 'buyback')
     RETURNING id, symbol`
  );
  const stockId = Object.fromEntries(stockRows.map((row) => [row.symbol, Number(row.id)]));
  await pool.query(`INSERT INTO market.asset_buybacks (asset_id, frozen_price, target_max_supply, held_at_start) VALUES ($1, 20, 1400, 1500)`, [stockId.FRZ]);
  const player = async (name, { cash = 0, isAdmin = false } = {}) => {
    const { rows } = await pool.query(
      `INSERT INTO market.users (username, username_normalized, email, email_verified, password_hash, password_salt, password_params_json, is_admin)
       VALUES ($1, lower($1), lower($1) || '@example.test', true, 'x', 'x', '{}', $2) RETURNING id`,
      [name, isAdmin]
    );
    await pool.query(`INSERT INTO market.portfolio_cash_balances (user_id, cash_balance) VALUES ($1, $2)`, [rows[0].id, cash]);
    await pool.query(`INSERT INTO market.user_sessions (user_id, session_token_hash, expires_at) VALUES ($1, $2, now() + interval '1 day')`, [rows[0].id, `token-${name}`]);
    return Number(rows[0].id);
  };
  const staff = await player("staffer", { isAdmin: true });
  const otherAdmin = await player("otheradmin", { isAdmin: true });
  const altA = await player("AltOne", { cash: 5000 });
  const altB = await player("alttwo", { cash: 0 });
  const bystander = await player("bystander", { cash: 0 });
  const holding = (userId, symbol, quantity) =>
    pool.query(`INSERT INTO market.portfolio_holdings (user_id, asset_id, quantity, avg_cost_basis) VALUES ($1, $2, $3, 9)`, [userId, stockId[symbol], quantity]);
  await holding(altA, "AQA", 300);
  await holding(altB, "AQA", 200);
  await holding(altB, "FRZ", 50);
  await holding(bystander, "AQA", 800);
  await holding(bystander, "FRZ", 1450);
  await pool.query(`INSERT INTO market.referrals (referrer_id, referee_id, status, referrer_status) VALUES ($1, $2, 'paid', 'paid')`, [altA, altB]);
  const actor = { id: staff, username: "staffer" };

  // altA queues a buy: its Cash is held until the batch.
  const queued = await trading.submitLiveOrder(pool, { userId: altA, symbol: "AQA", side: "buy", quantity: 10 });
  const cashOf = async (id) => (await pool.query(`SELECT cash_balance::float8 AS cash, held_cash::float8 AS held FROM market.portfolio_cash_balances WHERE user_id = $1`, [id])).rows[0];
  const before = await cashOf(altA);
  assert.ok(before.held > 0, "the queued buy holds Cash");
  assert.equal(before.cash + before.held, 5000);

  // The case: names and ids mixed, one that matches nothing, and an admin (who can't be acted on).
  const report = await enforcement.caseReport(pool, { accounts: ["altone", `#${altB}`, "nobody", "otheradmin"] }, { actorId: staff });
  assert.deepEqual(report.not_found, ["nobody"]);
  assert.deepEqual(report.accounts.map((account) => account.id).sort(), [otherAdmin, altA, altB].sort());
  assert.equal(report.accounts.find((account) => account.id === otherAdmin).blocked, "admin");
  const a = report.accounts.find((account) => account.id === altA);
  assert.equal(a.shares, 300);
  assert.equal(a.pending_orders, 1);
  assert.equal(a.referrals_paid, 1);
  assert.deepEqual(report.accounts.find((account) => account.id === altB).referred_by, { id: altA, username: "AltOne", in_case: true, status: "paid", reason: null });
  assert.equal(report.totals.shares, 550);
  assert.equal(report.totals.actionable, 2);
  const aqa = report.stocks.find((stock) => stock.symbol === "AQA");
  assert.equal(aqa.case_shares, 500);
  assert.equal(aqa.holders, 2);
  assert.equal(aqa.held_by_others, 800);
  assert.equal(aqa.pct_of_max, 35.7);
  assert.equal(aqa.for_sale_after - aqa.for_sale_now, 500);
  const link = report.links.find((entry) => entry.a === Math.min(altA, altB) && entry.b === Math.max(altA, altB));
  assert.ok(link?.kinds.includes("referral"), "the invite between them is a link");
  assert.equal(report.links_error, null);
  assert.ok(!JSON.stringify(report).includes("@example.test"), "no emails in the report");

  // Refusals, before anything changes.
  const ids = [altA, altB];
  const body = { user_ids: ids, reason: "Alts are against the rules.", confirm: "BAN 2", expect_shares: 550 };
  const refused = async (patch, code) => assert.rejects(enforcement.enforce(pool, actor, { ...body, ...patch }), (error) => error.code === code);
  await refused({ confirm: "BAN 3" }, "confirm_mismatch");
  await refused({ reason: "  " }, "reason_required");
  await refused({ expect_shares: 549 }, "case_changed");
  await refused({ user_ids: [altA, otherAdmin], confirm: "BAN 2" }, "cannot_suspend_admin");
  await refused({ user_ids: [altA, staff], confirm: "BAN 2" }, "cannot_suspend_self");
  await refused({ user_ids: [altA, 999999], confirm: "BAN 2" }, "user_not_found");
  assert.equal(Number((await pool.query(`SELECT count(*) FROM market.portfolio_holdings WHERE user_id = ANY($1::bigint[])`, [ids])).rows[0].count), 3, "nothing moved");

  // The press.
  const now = new Date();
  const tick = supply.nextTickAfter(now);
  const { result, after } = await enforcement.enforce(pool, actor, body, { now });
  assert.equal(result.noop, false);
  assert.equal(result.suspended, 2);
  assert.equal(result.orders_cancelled, 1);
  assert.equal(result.shares_released, 550);
  assert.equal(result.sessions_revoked, 2);
  assert.equal(result.release_at, tick.toISOString());
  assert.deepEqual(after.revokedUserIds.sort(), ids.slice().sort());
  assert.deepEqual(after.assetIds.sort(), [stockId.AQA, stockId.FRZ].sort());

  // Their holdings are gone and the queued buy's Cash is back; the bystander keeps everything.
  const { rows: left } = await pool.query(`SELECT user_id, asset_id, quantity::float8 AS quantity FROM market.portfolio_holdings ORDER BY user_id, asset_id`);
  assert.deepEqual(left.map((row) => row.user_id).filter((id) => ids.includes(Number(id))), []);
  assert.equal(left.filter((row) => Number(row.user_id) === bystander).length, 2);
  const afterCash = await cashOf(altA);
  assert.equal(afterCash.held, 0);
  assert.equal(afterCash.cash, 5000, "the held Cash came back, and nothing was paid for the shares");
  assert.equal((await pool.query(`SELECT status FROM market.trade_orders WHERE id = $1`, [queued.order_id])).rows[0].status, "cancelled");

  // Supply: held counts match the holdings (marketAdmin's check), held + broker = max, and AQA's 500
  // wait for the next tick. FRZ was 100 over its max, so taking back 50 frees nothing to sell.
  const { rows: stocks } = await pool.query(`
    SELECT a.symbol, a.circulating_supply::float8 AS held, a.treasury_supply::float8 AS treasury, a.max_supply::float8 AS max, a.supply_holds,
           COALESCE((SELECT SUM(h.quantity) FROM market.portfolio_holdings h WHERE h.asset_id = a.id), 0)::float8 AS holdings
    FROM market.market_assets a ORDER BY a.symbol`);
  for (const row of stocks) assert.equal(row.holdings, row.held, `${row.symbol}: holdings match`);
  const [aqaRow, frzRow] = [stocks.find((row) => row.symbol === "AQA"), stocks.find((row) => row.symbol === "FRZ")];
  assert.equal(aqaRow.held, 800);
  assert.equal(aqaRow.held + aqaRow.treasury, aqaRow.max);
  assert.deepEqual(aqaRow.supply_holds, [{ at: tick.toISOString(), shares: 500 }]);
  const aqaAsset = { ...aqaRow, circulating_supply: aqaRow.held, treasury_supply: aqaRow.treasury, max_supply: aqaRow.max, broker_buffer_pct: 0.02, trading_state: "open" };
  assert.equal(supply.sharesForSale(aqaAsset, now), 100 - 28, "an order placed before the tick can't take them");
  assert.equal(supply.sharesForSale(aqaAsset, tick.getTime()), 100 - 28, "nor one in the tick's own batch");
  assert.equal(supply.sharesForSale(aqaAsset, tick.getTime() + 10 * MIN), 600 - 28, "one placed after the tick can");
  assert.equal(frzRow.held, 1450);
  assert.equal(frzRow.treasury, 0);
  assert.deepEqual(frzRow.supply_holds, []);

  // The record: a ledger row per holding, the case row with the snapshot, a suspension row per account.
  const { rows: ledger } = await pool.query(
    `SELECT user_id, asset_id, quantity_delta::float8 AS q, cash_delta::float8 AS cash, reference_id FROM market.ledger_entries WHERE entry_type = $1 ORDER BY user_id, asset_id`,
    [enforcement.RELEASE_ENTRY]
  );
  assert.equal(ledger.length, 3);
  assert.ok(ledger.every((row) => row.cash === 0 && Number(row.reference_id) === result.action_id));
  assert.equal(ledger.reduce((sum, row) => sum + row.q, 0), -550);
  const { rows: actions } = await pool.query(`SELECT action, target_id, details FROM market.admin_actions ORDER BY id`);
  const caseRow = actions.find((row) => row.action === "alt.enforce");
  assert.equal(caseRow.details.holdings.length, 3);
  assert.deepEqual(caseRow.details.holdings.find((row) => row.user_id === altA), { user_id: altA, asset_id: stockId.AQA, symbol: "AQA", quantity: 300, avg_cost_basis: 9 });
  assert.equal(caseRow.details.orders_cancelled.length, 1);
  assert.deepEqual(actions.filter((row) => row.action === "user.suspend").map((row) => Number(row.target_id)).sort(), ids.slice().sort());

  // Banned: permanent, with the reason, signed out everywhere, and the bystander untouched.
  const { rows: users } = await pool.query(`SELECT id, suspended_at, suspended_until, suspension_reason FROM market.users WHERE id = ANY($1::bigint[]) ORDER BY id`, [[...ids, bystander]]);
  for (const row of users) {
    if (Number(row.id) === bystander) assert.equal(row.suspended_at, null);
    else {
      assert.ok(row.suspended_at);
      assert.equal(row.suspended_until, null);
      assert.equal(row.suspension_reason, "Alts are against the rules.");
    }
  }
  const { rows: sessions } = await pool.query(`SELECT user_id, revoked_at FROM market.user_sessions WHERE user_id = ANY($1::bigint[])`, [[...ids, bystander]]);
  for (const row of sessions) assert.equal(Boolean(row.revoked_at), Number(row.user_id) !== bystander);

  // Pressing it again changes nothing and logs nothing, even after a banned player signs back in to
  // read why.
  await pool.query(`INSERT INTO market.user_sessions (user_id, session_token_hash, expires_at) VALUES ($1, 'token-back', now() + interval '1 day')`, [altA]);
  const again = await enforcement.enforce(pool, actor, { ...body, expect_shares: 0 });
  assert.equal(again.result.noop, true);
  assert.equal(Number((await pool.query(`SELECT count(*) FROM market.admin_actions`)).rows[0].count), actions.length);
  assert.equal((await pool.query(`SELECT revoked_at FROM market.user_sessions WHERE session_token_hash = 'token-back'`)).rows[0].revoked_at, null, "their new session stays");

  // The case page afterwards shows them banned with nothing held.
  const afterReport = await enforcement.caseReport(pool, { user_ids: ids }, { actorId: staff });
  assert.equal(afterReport.totals.shares, 0);
  assert.equal(afterReport.totals.already_suspended, 2);
  assert.ok(afterReport.accounts.every((account) => account.suspension?.permanent));
  // A shared link with an id that matches no account says so.
  const stale = await enforcement.caseReport(pool, { user_ids: [altA, 999999] }, { actorId: staff });
  assert.deepEqual(stale.not_found, ["#999999"]);
  assert.equal(stale.confirm_phrase, "BAN 1");
});
