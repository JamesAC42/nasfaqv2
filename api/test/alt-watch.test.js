const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { Pool } = require("pg");
const { buildReport, creditEvidence, placeSql } = require("../src/services/altWatch");
const { deviceRecordingEnabled, hashDevice, readDeviceId } = require("../src/services/deviceId");

// Alt watch (services/altWatch.js) and the device id (services/deviceId.js): the grouping rule on
// made-up evidence, then everything end to end on a freshly migrated database of its own.

const place = (x, y, { ip = true, device = false } = {}) => ({ x, y, kind: "place", ip, device, value: 0 });
const credit = (x, y, value, to = y) => ({ x, y, kind: "credit", value, to, sources: { trades: { n: 1, amount: value } } });
const handoff = (from, to, shares = 50, value = 500) => ({
  x: Math.min(from, to),
  y: Math.max(from, to),
  kind: "handoff",
  value,
  directions: [{ from, to, times: 2, shares, seller_share: 1 }],
});
const orders = (x, y, strong = false) => ({ x, y, kind: "orders", value: 0, together: strong ? 9 : 5, stocks: strong ? 3 : 1, ratio: 0.9, median_gap_s: 30, strong });

test("device ids are off unless DEVICE_COOKIE is on; while off, the place query doesn't read device hashes", () => {
  for (const value of [undefined, "", "off", "false", "0", "maybe"]) assert.equal(deviceRecordingEnabled({ DEVICE_COOKIE: value }), false, String(value));
  for (const value of ["on", "ON", " yes ", "true", "1"]) assert.equal(deviceRecordingEnabled({ DEVICE_COOKIE: value }), true, value);
  assert.doesNotMatch(placeSql({ device: false }), /device_hash/);
  assert.match(placeSql({ device: true }), /signup_device_hash/);
});

test("a shared IP alone links nobody and isn't even a lead", () => {
  const report = buildReport([place(1, 2)]);
  assert.deepEqual(report, { groups: [], leads: [] });
});

test("IP and device together are one kind (same place): a lead, not a group", () => {
  const report = buildReport([place(1, 2, { ip: true }), place(1, 2, { ip: false, device: true })]);
  assert.equal(report.groups.length, 0);
  assert.equal(report.leads.length, 1);
  assert.equal(report.leads[0].kind, "place");
  assert.deepEqual(report.leads[0].links[0].evidence.place, { ip: true, device: true, value: 0 });
});

test("two different kinds make a group; groups rank by value moved", () => {
  const report = buildReport([
    place(1, 2),
    credit(1, 2, 42_000, 1),
    orders(3, 4),
    { x: 3, y: 4, kind: "sessions", value: 0, times: 4, median_gap_s: 60 },
    place(5, 6),
    credit(5, 6, 9_000),
  ]);
  assert.deepEqual(
    report.groups.map((group) => group.ids),
    [[1, 2], [5, 6], [3, 4]]
  );
  assert.deepEqual(report.groups[0].links[0].kinds, ["credit", "place"]);
  assert.equal(report.groups[0].value_moved.total, 42_000);
  assert.equal(report.groups[2].value_moved.total, 0);
  assert.deepEqual(report.leads, []);
});

test("a group grows through any two-kind link, and keeps its one-kind links as context", () => {
  const report = buildReport([place(1, 2), credit(1, 2, 1_000), orders(2, 3), handoff(3, 2), orders(3, 4)]);
  assert.deepEqual(report.groups.map((group) => group.ids), [[1, 2, 3]]);
  // 3-4 has one kind and 4 is outside the group: a lead.
  assert.deepEqual(report.leads.map((lead) => [lead.kind, lead.ids]), [["orders", [3, 4]]]);
});

test("one account taking hand-offs from several sellers is one lead; trading together alone is a lead", () => {
  const report = buildReport([handoff(11, 10), handoff(12, 10), handoff(13, 10), orders(20, 21, true), orders(21, 22, true), orders(20, 22, true)]);
  assert.equal(report.groups.length, 0);
  assert.deepEqual(
    report.leads.map((lead) => [lead.kind, lead.ids]),
    [
      ["handoff", [10, 11, 12, 13]],
      ["orders", [20, 21, 22]],
    ]
  );
  assert.equal(report.leads[0].value_moved.handoff_shares, 150);
  assert.equal(report.leads[0].value_moved.handoff_value, 1_500);
});

test("leads rank by value moved, then by how telling their kind is", () => {
  const report = buildReport([
    { x: 1, y: 2, kind: "lookalike", value: 0, name: true, inbox: false, domain: false, minutes_apart: 5 },
    credit(3, 4, 300),
    place(5, 6, { ip: false, device: true }),
    orders(7, 8),
  ]);
  assert.deepEqual(report.leads.map((lead) => lead.kind), ["credit", "orders", "place", "lookalike"]);
});

test("holdings never link, but show what a group holds and break ties", () => {
  const holdings = new Map([
    [1, [{ symbol: "AAA", quantity: 1000, max_supply: 2500, circulating_supply: 2450 }]],
    [2, [{ symbol: "AAA", quantity: 900, max_supply: 2500, circulating_supply: 2450 }, { symbol: "BBB", quantity: 10, max_supply: 10000, circulating_supply: 100 }]],
    [3, [{ symbol: "AAA", quantity: 500, max_supply: 2500, circulating_supply: 2450 }]],
    [4, [{ symbol: "AAA", quantity: 50, max_supply: 2500, circulating_supply: 2450 }]],
  ]);
  assert.deepEqual(buildReport([], { holdings }), { groups: [], leads: [] });
  const report = buildReport([place(3, 4), orders(3, 4), place(1, 2), orders(1, 2)], { holdings });
  assert.deepEqual(report.groups.map((group) => group.ids), [[1, 2], [3, 4]]);
  assert.deepEqual(report.groups[0].holdings, [{ symbol: "AAA", pct_of_max: 76, stock_pct_full: 98 }]);
  assert.deepEqual(report.groups[1].holdings, [{ symbol: "AAA", pct_of_max: 22, stock_pct_full: 98 }]);
});

test("credit evidence: thresholds, forfeits, pools add no value, and who ended up ahead", () => {
  const rows = [
    { x: 1, y: 2, source: "sales", n: 2, amount: 400, net_to_y: 400, forfeits: 0 }, // too small
    { x: 3, y: 4, source: "sales", n: 4, amount: 10_000, net_to_y: -10_000, forfeits: 0 },
    { x: 5, y: 6, source: "duels", n: 1, amount: 4_750, net_to_y: 4_750, forfeits: 1 },
    { x: 7, y: 8, source: "pools", n: 3, amount: 3_000, net_to_y: 0, forfeits: 0 },
    { x: 9, y: 10, source: "trades", n: 1, amount: 42_000, net_to_y: -42_000, forfeits: 0 },
  ];
  const evidence = creditEvidence(rows);
  assert.deepEqual(
    evidence.map((item) => [item.x, item.y, item.value, item.to, Object.keys(item.sources)]),
    [
      [3, 4, 10_000, 3, ["sales"]],
      [5, 6, 4_750, 6, ["duels"]],
      [7, 8, 0, null, ["pools"]],
      [9, 10, 42_000, 9, ["trades"]],
    ]
  );
  assert.equal(evidence[1].sources.duels.forfeits, 1);
});

// ── End to end ───────────────────────────────────────────────────────────────

const databaseUrl = process.env.CHAT_TEST_DATABASE_URL;

async function serve(t, ctx, mount) {
  const app = express();
  app.use(async (req, _res, next) => {
    try {
      req.ctx = await ctx(req);
      next();
    } catch (error) {
      next(error);
    }
  });
  app.use(express.json());
  mount(app);
  app.use((error, _req, res, _next) => {
    const status = { unauthenticated: 401, forbidden: 403 }[error?.code];
    res.status(status || 500).json({ error: status ? error.code : String(error?.message || error) });
  });
  const server = app.listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, path, { body, cookie, ip } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...(ip ? { "x-forwarded-for": ip } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    const cookies = res.headers.getSetCookie().map((line) => line.split(";")[0]);
    return { status: res.status, body: json, text, cookies, cacheControl: res.headers.get("cache-control") };
  };
}

const deviceOf = (cookies) => {
  const line = cookies.find((cookie) => cookie.startsWith("nasfaq_device="));
  return line ? readDeviceId({ headers: { cookie: line } }) : null;
};

test("alt watch and device ids end to end", { skip: !databaseUrl, timeout: 240_000 }, async (t) => {
  const target = new URL(databaseUrl);
  assert.ok(["127.0.0.1", "localhost"].includes(target.hostname));
  assert.equal(target.pathname, "/nasfaq_chat_test");
  const admin = new Pool({ connectionString: databaseUrl });
  try {
    await admin.query("DROP DATABASE IF EXISTS nasfaq_altwatch_test WITH (FORCE)");
    await admin.query("CREATE DATABASE nasfaq_altwatch_test");
  } finally {
    await admin.end();
  }
  target.pathname = "/nasfaq_altwatch_test";
  const pool = new Pool({ connectionString: target.href });
  const saved = { salt: process.env.IP_HASH_SALT, device: process.env.DEVICE_COOKIE };
  process.env.IP_HASH_SALT = "altwatch-test-salt";
  process.env.DEVICE_COOKIE = "on"; // off by default; the off tests unset it and put it back
  t.after(async () => {
    for (const [key, value] of [["IP_HASH_SALT", saved.salt], ["DEVICE_COOKIE", saved.device]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    await pool.end();
  });

  const { applySchema } = require("../src/migrations");
  const auth = require("../src/services/auth");
  const authRoutes = require("../src/routes/auth");
  const adminRoutes = require("../src/routes/admin");
  const altWatch = require("../src/services/altWatch");
  const { hashIp } = require("../src/services/ipHash");

  const quiet = [console.warn, console.log, console.info];
  console.warn = console.log = console.info = () => {};
  try {
    await applySchema(pool);
  } finally {
    [console.warn, console.log, console.info] = quiet;
  }
  console.warn = console.info = () => {};
  t.after(() => {
    [console.warn, console.log, console.info] = quiet;
  });

  // Stocks: FULL (98% held), and three ordinary ones.
  const assets = {};
  for (const [symbol, max, held] of [["FUL", 2500, 2450], ["ONE", 10000, 500], ["TWO", 10000, 500], ["SIX", 10000, 500]]) {
    await pool.query(`INSERT INTO yt.youtube_channels (youtube_channel_id, name_short) VALUES ($1, $1)`, [`UC${symbol}`]);
    const { rows } = await pool.query(
      `INSERT INTO market.market_assets (youtube_channel_id, symbol, display_name, status, max_supply, circulating_supply, treasury_supply, liquidity_depth, spread_bps, current_fair_value, current_fair_value_raw, current_mid_price)
       VALUES ($1, $2, $2, 'active', $3::numeric, $4::numeric, $3::numeric - $4::numeric, 2000, 150, 10, 10, 10) RETURNING id`,
      [`UC${symbol}`, symbol, max, held]
    );
    assets[symbol] = Number(rows[0].id);
  }

  // Plain, distinct names at a big provider, so no two accounts look alike unless a scenario says so.
  const addUser = async (username, { isAdmin = false, ip = null, device = null, ageDays = 40, email = `${username}@gmail.com` } = {}) => {
    const { rows } = await pool.query(
      `INSERT INTO market.users (username, username_normalized, email, email_normalized, email_verified, password_hash, password_salt, password_params_json, is_admin, created_at, signup_ip_hash, signup_device_hash)
       VALUES ($1, lower($1), $2, $2, true, 'x', 'x', '{}', $3, now() - make_interval(days => $4), $5, $6) RETURNING id`,
      [username, email, isAdmin, ageDays, ip ? hashIp(ip) : null, device ? hashDevice(device) : null]
    );
    return Number(rows[0].id);
  };
  // `at` is New York wall time on a day `daysAgo` back: [daysAgo, hour, minute, second].
  const nyTime = ([daysAgo, hour, minute, second = 0]) =>
    `((date_trunc('day', now() AT TIME ZONE 'America/New_York') - interval '${daysAgo} days' + interval '${hour} hours ${minute} minutes ${second} seconds') AT TIME ZONE 'America/New_York')`;
  // An order and its fill at the next 10-minute batch.
  const trade = async (userId, symbol, side, quantity, at) => {
    const { rows } = await pool.query(
      `INSERT INTO market.trade_orders (user_id, asset_id, side, order_type, requested_quantity, filled_quantity, status, requested_at)
       VALUES ($1, $2, $3, 'live_market', $4, $4, 'filled', ${nyTime(at)}) RETURNING id, requested_at`,
      [userId, assets[symbol], side, quantity]
    );
    await pool.query(
      `INSERT INTO market.trade_fills (order_id, asset_id, user_id, ts, side, price, quantity, gross_cash, fee_cash, net_cash, counterparty_type)
       VALUES ($1, $2, $3, date_trunc('hour', $4::timestamptz) + interval '10 minutes' * (floor(extract(minute FROM $4::timestamptz) / 10) + 1),
               $5, 10, $6::numeric, 10 * $6::numeric, 0, 10 * $6::numeric, 'treasury')`,
      [rows[0].id, assets[symbol], userId, rows[0].requested_at, side, quantity]
    );
  };
  const hold = (userId, symbol, quantity) =>
    pool.query(`INSERT INTO market.portfolio_holdings (user_id, asset_id, quantity, avg_cost_basis) VALUES ($1, $2, $3, 10)`, [userId, assets[symbol], quantity]);

  const bossId = await addUser("boss", { isAdmin: true });
  const playerId = await addUser("player");
  const boss = `nasfaq_session=${(await auth.createSession(pool, bossId)).token}`;
  const player = `nasfaq_session=${(await auth.createSession(pool, playerId)).token}`;

  // 1. Alts: one device, and 42,000 Credit in one direct trade. A group. One holds 40% of FUL.
  const altMain = await addUser("quill", { device: "aaaaaaaaaaaaaaaaaaaaaa" });
  const altTwo = await addUser("harbor", { device: "aaaaaaaaaaaaaaaaaaaaaa" });
  await hold(altMain, "FUL", 1000);
  await pool.query(
    `INSERT INTO games.card_trades (from_user_id, to_user_id, status, give_json, ask_json, expires_at, responded_at)
     VALUES ($1, $2, 'accepted', '{"cards":[],"cosmetics":[],"cash":42000,"shards":0}', '{"cards":[],"cosmetics":[],"cash":0,"shards":1}', now() + interval '1 day', now() - interval '2 days')`,
    [altTwo, altMain]
  );

  // 2. A ring that only trades together: four accounts, the same stock in turn, 25 s apart, at 11:23
  // New York on nine days across three stocks. A lead, not a group.
  const ring = [await addUser("otter"), await addUser("cobalt"), await addUser("lantern"), await addUser("prairie")];
  for (let day = 1; day <= 9; day += 1) {
    for (const [index, id] of ring.entries()) await trade(id, ["ONE", "TWO", "SIX"][day % 3], "buy", 180, [day, 11, 23, index * 25]);
  }

  // 3. The tick crowd: six accounts buy FUL within a minute after the same eight ticks. Nothing.
  const crowd = [];
  for (const name of ["walnut", "ember", "glacier", "thistle", "meadow", "copper"]) crowd.push(await addUser(name));
  for (let day = 1; day <= 2; day += 1) {
    for (const hour of [3, 9, 15, 21]) for (const [index, id] of crowd.entries()) await trade(id, "FUL", "buy", 40 + index * 10, [day, hour, 0, 10 + index * 8]);
  }

  // 4. A household: one IP address, nothing else. Nothing.
  const home = [await addUser("saffron", { ip: "203.0.113.9" }), await addUser("juniper", { ip: "203.0.113.9" })];

  // 5. A hub: three accounts each sell twice, and the hub buys the same amount right after. One lead.
  const hub = await addUser("anchor");
  const feeders = [await addUser("willow"), await addUser("granite"), await addUser("velvet")];
  for (const [index, id] of feeders.entries()) {
    for (const day of [2 + index * 2, 3 + index * 2]) {
      await trade(id, "ONE", "sell", 50, [day, 13, 31]);
      await trade(hub, "ONE", "buy", 50, [day, 13, 35]);
    }
  }

  // 6. A busy buyer: a seller sells ten times; a buyer happens to buy two of them back at the next
  // tick. Under the seller-share bar: nothing.
  const seller = await addUser("orchid");
  const busy = await addUser("falcon");
  for (let day = 1; day <= 10; day += 1) await trade(seller, "TWO", "sell", 40, [day, 20, 40]);
  for (const day of [1, 2]) await trade(busy, "TWO", "buy", 40, [day, 21, 0, 30]);

  // 7. Look-alike names and inboxes, nothing else. A lead.
  const alike = [await addUser("maplefan1"), await addUser("maplefan2")];

  // 9. Two students: the school's network and the school's email domain, nothing else. That's a shared
  // IP twice, not two kinds of evidence. Nothing.
  const campus = [
    await addUser("sparrow", { ip: "192.0.2.50", email: "sparrow@campus-mail.example" }),
    await addUser("heron", { ip: "192.0.2.50", email: "heron@campus-mail.example" }),
  ];

  // 8. Credit only: four card sales at 2,500. A lead worth 10,000.
  const payer = await addUser("thimble");
  const payee = await addUser("brook");
  for (let n = 0; n < 4; n += 1) {
    await pool.query(
      `INSERT INTO games.card_sales (card_key, asset_id, rarity, kind, price, seller_id, buyer_id, created_at) VALUES ('k', $1, 'common', 'fixed', 2500, $2, $3, now() - make_interval(days => $4))`,
      [assets.ONE, payee, payer, n + 1]
    );
  }

  await t.test("groups need two kinds; one-kind pairs are leads, ranked by value moved", async () => {
    const report = await altWatch.altWatch(pool, { days: 30, fresh: true });
    const idsOf = (entry) => entry.accounts.map((account) => account.id);
    assert.equal(report.ip_linking, true);
    assert.equal(report.device_linking, true);
    assert.deepEqual(report.groups.map(idsOf), [[altMain, altTwo]]);
    assert.deepEqual(report.groups[0].links[0].kinds, ["credit", "place"]);
    assert.equal(report.groups[0].value_moved.credit, 42_000);
    assert.equal(report.groups[0].links[0].evidence.credit.to, altMain);
    assert.deepEqual(report.groups[0].holdings, [{ symbol: "FUL", pct_of_max: 40, stock_pct_full: 98 }]);

    const leads = report.leads.map((lead) => [lead.kind, idsOf(lead)]);
    assert.deepEqual(leads, [
      ["credit", [payer, payee]],
      ["handoff", [hub, ...feeders]],
      ["orders", ring],
      ["lookalike", alike],
    ]);
    assert.equal(report.leads[0].value_moved.credit, 10_000);
    assert.equal(report.leads[1].value_moved.handoff_shares, 300);
    assert.equal(report.leads[2].links.every((link) => link.evidence.orders.strong), true);

    const named = new Set([...report.groups, ...report.leads].flatMap(idsOf));
    for (const id of [...crowd, ...home, ...campus, seller, busy]) assert.equal(named.has(id), false, `account ${id} isn't flagged`);
    assert.equal(report.ip_accounts, 4);
    assert.equal(report.device_accounts, 2);
  });

  await t.test("with device ids off, stored device hashes are no evidence: the alts are only a Credit lead", async () => {
    delete process.env.DEVICE_COOKIE;
    try {
      // No `fresh`: the report with device ids on is cached, and must not be served for this one.
      const report = await altWatch.altWatch(pool, { days: 30 });
      const idsOf = (entry) => entry.accounts.map((account) => account.id);
      assert.equal(report.device_linking, false);
      assert.equal(report.device_accounts, null);
      assert.equal(report.ip_accounts, 4);
      assert.deepEqual(report.groups, []);
      assert.deepEqual(
        report.leads.map((lead) => [lead.kind, idsOf(lead)]),
        [
          ["credit", [altMain, altTwo]],
          ["credit", [payer, payee]],
          ["handoff", [hub, ...feeders]],
          ["orders", ring],
          ["lookalike", alike],
        ]
      );
      assert.equal(report.leads[0].value_moved.credit, 42_000);
      const links = [...report.groups, ...report.leads].flatMap((entry) => entry.links);
      assert.equal(links.some((link) => link.evidence.place), false, "no place evidence: the device pair is gone, and a shared IP alone isn't listed");
    } finally {
      process.env.DEVICE_COOKIE = "on";
    }
  });

  const call = await serve(
    t,
    async (req) => ({ pool, redis: null, user: await auth.getAuthenticatedUser(pool, req) }),
    (app) => {
      app.use("/api/auth", authRoutes);
      app.use("/api/admin", adminRoutes);
    }
  );

  await t.test("the page's endpoint: staff only, no hashes or emails in it", async () => {
    assert.equal((await call("GET", "/api/admin/alt-watch")).status, 404, "signed out");
    assert.equal((await call("GET", "/api/admin/alt-watch", { cookie: player })).status, 404, "a player, while the flag is staff");
    const res = await call("GET", "/api/admin/alt-watch?days=30&fresh=1", { cookie: boss });
    assert.equal(res.status, 200);
    assert.equal(res.body.groups.length, 1);
    assert.doesNotMatch(res.text, /@/);
    for (const secret of [hashIp("203.0.113.9"), hashDevice("aaaaaaaaaaaaaaaaaaaaaa"), "signup_ip_hash", "signup_device_hash", "last_device_hash"]) {
      assert.equal(res.text.includes(secret), false, secret);
    }
  });

  let nextIp = 0;
  const register = (username, cookie) =>
    call("POST", "/api/auth/register", { body: { username, email: `${username}@example.org`, password: "correct horse battery", ogey: "rrat" }, cookie, ip: `198.51.100.${(nextIp += 1)}` });

  await t.test("sign-up gives a new browser a device id, after the session cookie, and records its hash", async () => {
    const res = await register("Newcomer");
    assert.equal(res.status, 201);
    assert.match(res.cookies[0], /^nasfaq_session=/, "the session cookie stays first");
    const device = deviceOf(res.cookies);
    assert.ok(device, "a device cookie");
    const { rows } = await pool.query(
      `SELECT u.signup_device_hash, s.last_device_hash FROM market.users u JOIN market.user_sessions s ON s.user_id = u.id WHERE u.id = $1`,
      [res.body.user.id]
    );
    assert.deepEqual(rows, [{ signup_device_hash: hashDevice(device), last_device_hash: hashDevice(device) }]);

    // A second account from the same browser keeps the id, and records the same hash.
    const second = await register("Secondcomer", `nasfaq_device=${device}`);
    assert.equal(second.status, 201);
    assert.equal(deviceOf(second.cookies), null, "no new device cookie");
    const { rows: again } = await pool.query(`SELECT signup_device_hash FROM market.users WHERE id = $1`, [second.body.user.id]);
    assert.equal(again[0].signup_device_hash, hashDevice(device));
  });

  await t.test("sign-in records the device; a failed one sets nothing; the device id outlives signing out", async () => {
    await register("Returner");
    const failed = await call("POST", "/api/auth/login", { body: { username: "Returner", password: "wrong password!" } });
    assert.equal(failed.status, 401);
    assert.deepEqual(failed.cookies, [], "no cookie for a failed sign-in");

    const signedIn = await call("POST", "/api/auth/login", { body: { username: "Returner", password: "correct horse battery" } });
    assert.equal(signedIn.status, 200);
    const device = deviceOf(signedIn.cookies);
    assert.ok(device);
    const session = signedIn.cookies.find((cookie) => cookie.startsWith("nasfaq_session="));
    const loggedOut = await call("POST", "/api/auth/logout", { cookie: `${session}; nasfaq_device=${device}` });
    assert.equal(deviceOf(loggedOut.cookies), null, "signing out leaves the device cookie alone");
    const back = await call("POST", "/api/auth/login", { body: { username: "Returner", password: "correct horse battery" }, cookie: `nasfaq_device=${device}` });
    assert.equal(deviceOf(back.cookies), null);
    // The two sign-in sessions (sign-up made its own browser id, since that request sent none).
    const { rows } = await pool.query(
      `SELECT s.last_device_hash FROM market.user_sessions s JOIN market.users u ON u.id = s.user_id WHERE u.username = 'Returner' ORDER BY s.id DESC LIMIT 2`
    );
    assert.deepEqual(rows.map((row) => row.last_device_hash), [hashDevice(device), hashDevice(device)]);
  });

  await t.test("a password reset sets no device cookie; its session picks the id up at the next /me", async () => {
    const savedBase = process.env.PUBLIC_APP_BASE_URL;
    process.env.PUBLIC_APP_BASE_URL = "https://holo.example";
    try {
      await register("Forgetful");
      const sent = [];
      const send = async (message) => (sent.push(message), "sent");
      const reset = async (cookie) => {
        // One link a minute per account: clear the last one to ask again.
        await pool.query(`DELETE FROM market.user_password_reset_tokens WHERE user_id = (SELECT id FROM market.users WHERE username = 'Forgetful')`);
        assert.equal(await auth.requestPasswordReset(pool, "Forgetful", { send }), "sent");
        const token = new URL(sent.at(-1).text.match(/https:\S+/)[0]).searchParams.get("token");
        return call("POST", "/api/auth/reset-password", { body: { token, password: "a brand new password" }, cookie });
      };
      const device = "dddddddddddddddddddddd";
      const withId = await reset(`nasfaq_device=${device}`);
      assert.equal(withId.status, 200);
      assert.deepEqual(withId.cookies.map((cookie) => cookie.split("=")[0]), ["nasfaq_session"]);
      const withoutId = await reset();
      assert.equal(withoutId.status, 200);
      assert.deepEqual(withoutId.cookies.map((cookie) => cookie.split("=")[0]), ["nasfaq_session"], "no device cookie: the next /me sets it");
      const hashes = async () =>
        (
          await pool.query(
            `SELECT s.last_device_hash FROM market.user_sessions s JOIN market.users u ON u.id = s.user_id WHERE u.username = 'Forgetful' ORDER BY s.id DESC LIMIT 2`
          )
        ).rows.map((row) => row.last_device_hash);
      assert.deepEqual(await hashes(), [null, null], "a reset records no device hash");
      // The first page load after a reset records the id the browser has.
      assert.equal((await call("GET", "/api/auth/me", { cookie: `${withoutId.cookies[0]}; nasfaq_device=${device}` })).status, 200);
      assert.deepEqual(await hashes(), [hashDevice(device), null]);
    } finally {
      if (savedBase === undefined) delete process.env.PUBLIC_APP_BASE_URL;
      else process.env.PUBLIC_APP_BASE_URL = savedBase;
    }
  });

  await t.test("a signed-in browser without one gets it from /api/auth/me, never cached", async () => {
    const me = await call("GET", "/api/auth/me", { cookie: player });
    assert.equal(me.status, 200);
    assert.ok(deviceOf(me.cookies));
    assert.equal(me.cacheControl, "private, no-store");
    const again = await call("GET", "/api/auth/me", { cookie: `${player}; nasfaq_device=${deviceOf(me.cookies)}` });
    assert.equal(deviceOf(again.cookies), null);
    const signedOut = await call("GET", "/api/auth/me");
    assert.equal(signedOut.status, 401);
    assert.deepEqual(signedOut.cookies, [], "signed-out visitors never get one");
  });

  await t.test("a session that was already open picks up the device id with its next last-seen write", async () => {
    const id = await addUser("lindenwood");
    const session = await auth.createSession(pool, id);
    const device = "bbbbbbbbbbbbbbbbbbbbbb";
    assert.equal((await call("GET", "/api/auth/me", { cookie: `nasfaq_session=${session.token}; nasfaq_device=${device}` })).status, 200);
    const { rows } = await pool.query(`SELECT last_device_hash FROM market.user_sessions WHERE user_id = $1`, [id]);
    assert.deepEqual(rows.map((row) => row.last_device_hash), [hashDevice(device)]);
  });

  for (const [label, value] of [["unset (the default)", undefined], ["set to off", "off"]]) {
    await t.test(`with DEVICE_COOKIE ${label}, sign-up, sign-in and /me set no device cookie and record no device hash`, async () => {
      if (value === undefined) delete process.env.DEVICE_COOKIE;
      else process.env.DEVICE_COOKIE = value;
      try {
        const name = value === undefined ? "Quietcomer" : "Stillcomer";
        const signedUp = await register(name);
        assert.equal(signedUp.status, 201);
        assert.deepEqual(signedUp.cookies.map((cookie) => cookie.split("=")[0]), ["nasfaq_session"]);
        const signedIn = await call("POST", "/api/auth/login", { body: { username: name, password: "correct horse battery" } });
        assert.equal(signedIn.status, 200);
        assert.equal(deviceOf(signedIn.cookies), null);
        // A browser that kept an id from before: still nothing new, and its hash isn't recorded.
        const old = "nasfaq_device=cccccccccccccccccccccc";
        const withOld = await call("POST", "/api/auth/login", { body: { username: name, password: "correct horse battery" }, cookie: old });
        assert.equal(deviceOf(withOld.cookies), null);
        const session = withOld.cookies.find((cookie) => cookie.startsWith("nasfaq_session="));
        await pool.query(`UPDATE market.user_sessions SET last_seen_at = now() - interval '1 hour' WHERE user_id = $1`, [signedUp.body.user.id]);
        const me = await call("GET", "/api/auth/me", { cookie: `${session}; ${old}` });
        assert.equal(me.status, 200);
        assert.equal(deviceOf(me.cookies), null);
        assert.equal(deviceOf((await call("GET", "/api/auth/me", { cookie: player })).cookies), null);
        const { rows } = await pool.query(
          `SELECT u.signup_device_hash, s.last_device_hash, s.last_seen_at > now() - interval '1 minute' AS seen
           FROM market.users u JOIN market.user_sessions s ON s.user_id = u.id WHERE u.id = $1 ORDER BY s.id`,
          [signedUp.body.user.id]
        );
        assert.deepEqual(rows.map(({ seen: _seen, ...row }) => row), Array(3).fill({ signup_device_hash: null, last_device_hash: null }));
        assert.equal(rows[2].seen, true, "/me's last-seen write ran, without a device hash");
      } finally {
        process.env.DEVICE_COOKIE = "on";
      }
    });
  }
});
