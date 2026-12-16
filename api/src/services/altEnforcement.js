// Enforcement (the admin page at /admin/enforcement, behind the `alt-watch` flag): an admin lists the
// accounts they believe are one player or one buying group, reviews what ties them together and what
// they hold, and with one press bans them all and takes their shares back for the market.
//
// The case report (caseReport) is read-only: each account (age, last seen, balances, shares, queued
// orders, who invited them), the stocks they hold as a share of each stock's max, the Alt watch
// evidence between them (services/altWatch.js) and the referrals inside the list. It also previews the
// action: what would be cancelled and released, and how many shares each stock would have for sale.
//
// The action (enforce), in one transaction, for every account on the list:
// - a permanent suspension with the reason the admin wrote (moderation.js: signed in, read-only, off
//   the leaderboards), and every session signed out (an account already banned for good keeps its ban);
// - every queued order cancelled, with the Cash a buy held given back to the account;
// - every share it holds taken back: the holding is removed (no Cash for it), a ledger row records it,
//   and the stock's held count drops. With the supply hold on (marketSupply.js), the shares go back on
//   sale at the next tick, like shares a player sold, so nobody online at that moment can sweep them;
//   with it off, at once. The price doesn't move: nothing was traded.
// One admin_actions row ("alt.enforce") keeps the whole snapshot (each holding with its cost basis,
// each cancelled order), so the record survives if an account is later cleared, plus a "user.suspend"
// row per account. Admins and the acting admin can't be on the list. The confirm phrase must name the
// count, and the share total must match the preview, so a list that changed since it was reviewed is
// refused. Pressing it again for the same accounts changes nothing.
//
// Locks follow the live order batch's order (liveOrderBatch.lockChunk): orders, stocks by id, Cash
// rows by account, holdings. Nothing here returns an email, an IP hash or a device hash.

const { gatherEvidence, KINDS, RULES } = require("./altWatch");
const { activeSuspensionSql, cleanText, logAction, moderationError, suspensionOf } = require("./moderation");
const supply = require("./marketSupply");
const trading = require("./trading");
const { deviceRecordingEnabled } = require("./deviceId");

/** The most accounts one case can hold. */
const MAX_ACCOUNTS = 100;
/** How far back the evidence between the accounts looks (Alt watch allows up to 90). */
const EVIDENCE_DAYS = 60;
/** The ledger row for a share taken back (reference_type admin_action, reference_id the alt.enforce row). */
const RELEASE_ENTRY = "enforcement_release";
/** How long the action waits for a row the live order batch holds before giving up. */
const LOCK_TIMEOUT_MS = 5_000;

const num = (value) => (value === null || value === undefined || value === "" ? 0 : Number(value));
const round = (value, places = 2) => Math.round(num(value) * 10 ** places) / 10 ** places;

function caseError(code, extra = {}) {
  return moderationError(code, extra);
}

/** The confirm phrase for acting on `count` accounts. */
const confirmPhrase = (count) => `BAN ${count}`;

/**
 * Splits what an admin pasted into ids ("123", "#123") and usernames, in order, without repeats.
 * Accepts a list or one string separated by commas, spaces or new lines; a leading @ is dropped.
 */
function parseAccountList(input) {
  const parts = (Array.isArray(input) ? input : String(input ?? "").split(/[\s,;]+/))
    .map((part) => String(part ?? "").trim().replace(/^@/, ""))
    .filter(Boolean);
  const seen = new Set();
  const out = [];
  for (const part of parts) {
    const idMatch = /^#?(\d{1,18})$/.exec(part);
    const entry = idMatch ? { kind: "id", value: Number(idMatch[1]), raw: part } : { kind: "name", value: part.toLowerCase(), raw: part };
    const key = `${entry.kind}:${entry.value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
  }
  return out;
}

/** Account ids for a case request: { accounts: [...] } or { user_ids: [...] }. Throws on a bad list. */
function idsFrom(list) {
  const ids = [...new Set((Array.isArray(list) ? list : []).map((value) => Number(value)))];
  if (!ids.length || ids.some((id) => !Number.isSafeInteger(id) || id <= 0)) throw caseError("invalid_case", { field: "user_ids" });
  if (ids.length > MAX_ACCOUNTS) throw caseError("invalid_case", { field: "too_many" });
  return ids.sort((a, b) => a - b);
}

async function resolveAccounts(db, input) {
  const entries = parseAccountList(input);
  if (!entries.length) throw caseError("invalid_case", { field: "accounts" });
  if (entries.length > MAX_ACCOUNTS) throw caseError("invalid_case", { field: "too_many" });
  const ids = entries.filter((entry) => entry.kind === "id").map((entry) => entry.value);
  const names = entries.filter((entry) => entry.kind === "name").map((entry) => entry.value);
  const { rows } = await db.query(
    `SELECT id, username, username_normalized FROM market.users WHERE id = ANY($1::bigint[]) OR username_normalized = ANY($2::text[])`,
    [ids, names]
  );
  const byId = new Map(rows.map((row) => [Number(row.id), row]));
  const byName = new Map(rows.map((row) => [row.username_normalized, row]));
  const found = [];
  const notFound = [];
  for (const entry of entries) {
    const row = entry.kind === "id" ? byId.get(entry.value) : byName.get(entry.value);
    if (row) found.push(Number(row.id));
    else notFound.push(entry.raw);
  }
  return { ids: [...new Set(found)].sort((a, b) => a - b), notFound };
}

/** The stock rows a case needs, with what the supply view reads. */
const ASSET_COLUMNS = `a.id, a.symbol, a.display_name, a.max_supply, a.circulating_supply, a.treasury_supply, a.broker_buffer_pct,
  a.supply_holds, a.trading_state, a.current_mid_price`;

/**
 * What releasing `released` shares does to a stock: the row as it would be right after (holds
 * included), and the shares for sale now and once the release lands (the tick after `now` with the
 * hold on; at once with it off).
 */
function releasePlan(asset, released, now = new Date()) {
  const held = num(asset.circulating_supply);
  const heldAfter = Math.max(0, held - released);
  const holds = supply.holdsAfterFill(asset, { delta: -released, soldAt: now, now });
  const after = { ...asset, circulating_supply: heldAfter, treasury_supply: Math.max(0, num(asset.max_supply) - heldAfter), supply_holds: holds };
  const releaseAt = supply.holdOn() ? supply.nextTickAfter(now) : now;
  return {
    holds,
    heldAfter,
    releaseAt,
    forSaleNow: supply.sharesForSale(asset, now),
    // An order placed right after the release time: the first one that can take them.
    forSaleAfter: supply.sharesForSale(after, new Date(releaseAt.getTime() + 60_000)),
  };
}

/**
 * The case page's data for what the admin pasted (`accounts`: usernames and ids) or for `user_ids`:
 * { generated_at, viewer_id, confirm_phrase, hold, not_found, accounts, totals, stocks, links,
 *   links_error }. Read-only.
 */
async function caseReport(pool, { accounts, user_ids: userIds } = {}, { actorId = null, now = new Date() } = {}) {
  let ids;
  let notFound = [];
  if (userIds !== undefined) ids = idsFrom(userIds);
  else ({ ids, notFound } = await resolveAccounts(pool, accounts));

  const report = {
    generated_at: now.toISOString(),
    evidence_days: EVIDENCE_DAYS,
    // Alt watch's thresholds, which its evidence wording quotes.
    rules: RULES,
    confirm_phrase: confirmPhrase(ids.length),
    hold: { on: supply.holdOn(), release_at: (supply.holdOn() ? supply.nextTickAfter(now) : now).toISOString() },
    not_found: notFound,
    accounts: [],
    totals: null,
    stocks: [],
    links: [],
    links_error: null,
  };
  if (!ids.length) {
    report.totals = { accounts: 0, actionable: 0, shares: 0, holdings_value: 0, pct_of_player_held: 0, pending_orders: 0, held_cash: 0 };
    return report;
  }

  const client = await pool.connect();
  let users;
  let holdings;
  let assets;
  let playerHeld;
  let referrals;
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '15s'");
    ({ rows: users } = await client.query(
      `SELECT u.id, u.username, u.created_at, u.email_verified, u.is_admin,
              u.suspended_at, u.suspended_until, u.suspension_reason, ${activeSuspensionSql("u")} AS suspended,
              (SELECT max(s.last_seen_at) FROM market.user_sessions s WHERE s.user_id = u.id) AS last_seen_at,
              COALESCE(c.cash_balance, 0) AS cash, COALESCE(c.held_cash, 0) AS held_cash, COALESCE(c.credit_balance, 0) AS credit,
              (SELECT count(*) FROM market.trade_orders o WHERE o.user_id = u.id AND o.status = 'pending') AS pending_orders
       FROM market.users u
       LEFT JOIN market.portfolio_cash_balances c ON c.user_id = u.id
       WHERE u.id = ANY($1::bigint[])
       ORDER BY u.id`,
      [ids]
    ));
    ({ rows: holdings } = await client.query(
      `SELECT h.user_id, h.asset_id, h.quantity, h.avg_cost_basis
       FROM market.portfolio_holdings h
       WHERE h.user_id = ANY($1::bigint[]) AND h.quantity > 0`,
      [ids]
    ));
    const assetIds = [...new Set(holdings.map((row) => Number(row.asset_id)))];
    ({ rows: assets } = await client.query(`SELECT ${ASSET_COLUMNS} FROM market.market_assets a WHERE a.id = ANY($1::bigint[])`, [assetIds]));
    ({ rows: playerHeld } = await client.query(`SELECT COALESCE(SUM(quantity), 0) AS held FROM market.portfolio_holdings WHERE quantity > 0`));
    ({ rows: referrals } = await client.query(
      `SELECT r.referrer_id, r.referee_id, r.status, r.reason, r.referrer_status, ru.username AS referrer_username,
              (r.referrer_cash + r.referee_cash) AS cash_paid, (r.referrer_credit + r.referee_credit) AS credit_paid
       FROM market.referrals r
       JOIN market.users ru ON ru.id = r.referrer_id
       WHERE r.referee_id = ANY($1::bigint[]) OR r.referrer_id = ANY($1::bigint[])`,
      [ids]
    ));
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  // Ids from a shared link that no longer match an account.
  const foundIds = new Set(users.map((row) => Number(row.id)));
  report.not_found.push(...ids.filter((id) => !foundIds.has(id)).map((id) => `#${id}`));
  ids = ids.filter((id) => foundIds.has(id));
  report.confirm_phrase = confirmPhrase(ids.length);

  const inCase = new Set(ids);
  const assetById = new Map(assets.map((row) => [Number(row.id), row]));
  const sharesBy = new Map();
  const valueBy = new Map();
  const stocksBy = new Map();
  const heldBy = new Map();
  const perStock = new Map();
  for (const row of holdings) {
    const userId = Number(row.user_id);
    const asset = assetById.get(Number(row.asset_id));
    const quantity = num(row.quantity);
    sharesBy.set(userId, (sharesBy.get(userId) || 0) + quantity);
    valueBy.set(userId, (valueBy.get(userId) || 0) + quantity * num(asset?.current_mid_price));
    stocksBy.set(userId, (stocksBy.get(userId) || 0) + 1);
    if (!heldBy.has(userId)) heldBy.set(userId, []);
    heldBy.get(userId).push({ asset_id: Number(row.asset_id), quantity: round(quantity, 4) });
    const entry = perStock.get(Number(row.asset_id)) || { shares: 0, holders: 0 };
    entry.shares += quantity;
    entry.holders += 1;
    perStock.set(Number(row.asset_id), entry);
  }
  const referredBy = new Map();
  const paidInvites = new Map();
  for (const row of referrals) {
    const referee = Number(row.referee_id);
    const referrer = Number(row.referrer_id);
    if (inCase.has(referee)) {
      referredBy.set(referee, { id: referrer, username: row.referrer_username, in_case: inCase.has(referrer), status: row.status, reason: row.reason || null });
    }
    if (inCase.has(referrer) && row.referrer_status === "paid") paidInvites.set(referrer, (paidInvites.get(referrer) || 0) + 1);
  }

  const blockedReason = (row) => (row.is_admin ? "admin" : actorId !== null && Number(row.id) === Number(actorId) ? "self" : null);
  report.accounts = users.map((row) => {
    const id = Number(row.id);
    return {
      id,
      username: row.username,
      created_at: row.created_at,
      email_verified: Boolean(row.email_verified),
      is_admin: Boolean(row.is_admin),
      blocked: blockedReason(row),
      suspension: suspensionOf(row),
      last_seen_at: row.last_seen_at || null,
      cash: round(row.cash),
      held_cash: round(row.held_cash),
      credit: round(row.credit),
      shares: round(sharesBy.get(id) || 0, 4),
      holdings_value: round(valueBy.get(id) || 0),
      stocks: stocksBy.get(id) || 0,
      // Each stock it holds, so a preview for some of the list is exact.
      holdings: heldBy.get(id) || [],
      pending_orders: num(row.pending_orders),
      referred_by: referredBy.get(id) || null,
      referrals_paid: paidInvites.get(id) || 0,
    };
  });

  report.stocks = [...perStock.entries()]
    .map(([assetId, entry]) => {
      const asset = assetById.get(assetId);
      const max = num(asset.max_supply);
      const held = num(asset.circulating_supply);
      const plan = releasePlan(asset, entry.shares, now);
      return {
        asset_id: assetId,
        symbol: asset.symbol,
        display_name: asset.display_name,
        trading_state: asset.trading_state || "open",
        case_shares: round(entry.shares, 4),
        holders: entry.holders,
        max_supply: max,
        held_by_players: held,
        held_by_others: round(Math.max(0, held - entry.shares), 4),
        pct_of_max: max > 0 ? round((100 * entry.shares) / max, 1) : null,
        pct_of_held: held > 0 ? round((100 * entry.shares) / held, 1) : null,
        price: round(asset.current_mid_price, 4),
        value: round(entry.shares * num(asset.current_mid_price)),
        for_sale_now: round(plan.forSaleNow, 4),
        for_sale_after: round(plan.forSaleAfter, 4),
      };
    })
    .sort((a, b) => (b.pct_of_max ?? 0) - (a.pct_of_max ?? 0) || b.case_shares - a.case_shares);

  const shares = report.accounts.reduce((sum, account) => sum + account.shares, 0);
  const allHeld = num(playerHeld[0]?.held);
  report.totals = {
    accounts: report.accounts.length,
    actionable: report.accounts.filter((account) => !account.blocked).length,
    blocked: report.accounts.filter((account) => account.blocked).length,
    already_suspended: report.accounts.filter((account) => account.suspension?.permanent).length,
    shares: round(shares, 4),
    holdings_value: round(report.accounts.reduce((sum, account) => sum + account.holdings_value, 0)),
    pct_of_player_held: allHeld > 0 ? round((100 * shares) / allHeld, 1) : 0,
    pending_orders: report.accounts.reduce((sum, account) => sum + account.pending_orders, 0),
    held_cash: round(report.accounts.reduce((sum, account) => sum + account.held_cash, 0)),
    stocks: report.stocks.length,
  };

  // What ties them together: Alt watch's evidence between two accounts on the list, and invites
  // between them. A slow evidence read doesn't sink the page: the links come back empty with a note.
  const links = new Map();
  const linkFor = (x, y) => {
    const a = Math.min(x, y);
    const b = Math.max(x, y);
    const key = `${a}:${b}`;
    if (!links.has(key)) links.set(key, { a, b, kinds: [], evidence: {} });
    return links.get(key);
  };
  for (const row of referrals) {
    const referrer = Number(row.referrer_id);
    const referee = Number(row.referee_id);
    if (!inCase.has(referrer) || !inCase.has(referee) || referrer === referee) continue;
    const link = linkFor(referrer, referee);
    link.evidence.referral = { from: referrer, to: referee, status: row.status, reason: row.reason || null, paid_to_inviter: row.referrer_status === "paid" };
  }
  if (ids.length > 1) {
    const evidenceClient = await pool.connect();
    try {
      await evidenceClient.query("BEGIN READ ONLY");
      await evidenceClient.query("SET LOCAL statement_timeout = '20s'");
      const evidence = await gatherEvidence(evidenceClient, { days: EVIDENCE_DAYS, device: deviceRecordingEnabled() });
      await evidenceClient.query("COMMIT");
      for (const item of evidence) {
        if (!inCase.has(item.x) || !inCase.has(item.y) || item.x === item.y) continue;
        const link = linkFor(item.x, item.y);
        const { x: _x, y: _y, kind, ...details } = item;
        const prior = link.evidence[kind];
        link.evidence[kind] = prior && kind === "place" ? { ...prior, ip: prior.ip || details.ip, device: prior.device || details.device } : details;
      }
    } catch (error) {
      await evidenceClient.query("ROLLBACK").catch(() => {});
      report.links_error = error?.code === "57014" ? "timeout" : "unavailable";
    } finally {
      evidenceClient.release();
    }
  }
  const order = [...KINDS, "referral"];
  report.links = [...links.values()]
    .map((link) => ({ ...link, kinds: order.filter((kind) => link.evidence[kind]) }))
    .filter((link) => link.kinds.length)
    .sort((x, y) => y.kinds.length - x.kinds.length || x.a - y.a || x.b - y.b);
  return report;
}

/**
 * Bans the accounts in `body.user_ids` and takes their shares back (see the top). Body:
 * { user_ids, reason, confirm: "BAN <count>", release_shares (default true), expect_shares }.
 * Returns { action_id, noop, suspended, already_suspended, sessions_revoked, orders_cancelled,
 * cash_released, shares_released, release_at, stocks: [{ symbol, shares, for_sale_after }] } and, for
 * after the commit, { revokedUserIds, assetIds, cancelledOrders }.
 */
async function enforce(pool, actor, body, { now = new Date() } = {}) {
  const ids = idsFrom(body?.user_ids);
  const reason = cleanText(body?.reason);
  if (!reason) throw caseError("reason_required", { field: "reason" });
  if (String(body?.confirm ?? "").trim().toUpperCase() !== confirmPhrase(ids.length)) throw caseError("confirm_mismatch", { field: "confirm" });
  const releaseShares = body?.release_shares !== false;
  const expectShares = Number(body?.expect_shares);
  if (releaseShares && !Number.isFinite(expectShares)) throw caseError("invalid_case", { field: "expect_shares" });
  if (ids.includes(Number(actor.id))) throw caseError("cannot_suspend_self");

  const client = await pool.connect();
  let outcome;
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`);

    const { rows: users } = await client.query(
      `SELECT id, username, is_admin, suspended_at, suspended_until, suspension_reason FROM market.users WHERE id = ANY($1::bigint[]) ORDER BY id FOR UPDATE`,
      [ids]
    );
    if (users.length !== ids.length) {
      const found = new Set(users.map((row) => Number(row.id)));
      throw caseError("user_not_found", { field: ids.filter((id) => !found.has(id)).join(",") });
    }
    const admin = users.find((row) => row.is_admin);
    if (admin) throw caseError("cannot_suspend_admin", { field: admin.username });

    // The batch's lock order: orders, stocks, Cash rows, holdings.
    const { rows: orders } = await client.query(
      `SELECT o.id, o.user_id, o.asset_id, o.side, o.requested_quantity, o.held_cash, a.symbol
       FROM market.trade_orders o JOIN market.market_assets a ON a.id = o.asset_id
       WHERE o.user_id = ANY($1::bigint[]) AND o.status = 'pending'
       ORDER BY o.execute_after ASC NULLS FIRST, o.id ASC
       FOR UPDATE OF o`,
      [ids]
    );
    let assets = [];
    let holdings = [];
    if (releaseShares) {
      const { rows: heldIn } = await client.query(
        `SELECT DISTINCT asset_id FROM market.portfolio_holdings WHERE user_id = ANY($1::bigint[]) AND quantity > 0`,
        [ids]
      );
      ({ rows: assets } = await client.query(
        `SELECT ${ASSET_COLUMNS} FROM market.market_assets a WHERE a.id = ANY($1::bigint[]) ORDER BY a.id FOR NO KEY UPDATE OF a`,
        [heldIn.map((row) => row.asset_id)]
      ));
    }
    await client.query(`SELECT user_id FROM market.portfolio_cash_balances WHERE user_id = ANY($1::bigint[]) ORDER BY user_id FOR UPDATE`, [ids]);
    if (releaseShares) {
      ({ rows: holdings } = await client.query(
        `SELECT user_id, asset_id, quantity, avg_cost_basis FROM market.portfolio_holdings
         WHERE user_id = ANY($1::bigint[]) AND quantity > 0
         ORDER BY user_id, asset_id
         FOR UPDATE`,
        [ids]
      ));
    }
    const assetById = new Map(assets.map((row) => [Number(row.id), row]));
    if (holdings.some((row) => !assetById.has(Number(row.asset_id)))) throw caseError("case_changed", { field: "holdings" });
    const totalShares = holdings.reduce((sum, row) => sum + num(row.quantity), 0);
    if (releaseShares && Math.abs(totalShares - expectShares) > 0.01) throw caseError("case_changed", { field: "shares" });

    // Accounts already banned for good keep their ban (and the reason they were given). Their sessions
    // aren't touched again: a banned player may sign back in to read why, and pressing again for the
    // same list must change nothing.
    const toSuspend = users.filter((row) => !suspensionOf(row)?.permanent);
    if (!toSuspend.length && !orders.length && !holdings.length) {
      await client.query("ROLLBACK");
      return {
        result: { action_id: null, noop: true, suspended: 0, already_suspended: users.length, sessions_revoked: 0, orders_cancelled: 0, cash_released: 0, shares_released: 0, release_at: null, stocks: [], accounts: users.map((row) => ({ id: Number(row.id), username: row.username })) },
        after: { revokedUserIds: [], assetIds: [], cancelledOrders: [] },
      };
    }

    // The plan, worked out before anything is written, so the log row carries all of it.
    const byAsset = new Map();
    for (const row of holdings) byAsset.set(Number(row.asset_id), (byAsset.get(Number(row.asset_id)) || 0) + num(row.quantity));
    const stockPlans = [...byAsset.entries()]
      .map(([assetId, shares]) => ({ asset: assetById.get(assetId), shares, plan: releasePlan(assetById.get(assetId), shares, now) }))
      .sort((a, b) => b.shares - a.shares);
    const releaseAt = releaseShares && holdings.length ? (supply.holdOn() ? supply.nextTickAfter(now) : now) : null;
    const usernameOf = new Map(users.map((row) => [Number(row.id), row.username]));
    const symbolOf = new Map(assets.map((row) => [Number(row.id), row.symbol]));
    const cashReleased = orders.reduce((sum, row) => sum + Math.max(0, num(row.held_cash)), 0);

    const action = await logAction(client, {
      actor,
      action: "alt.enforce",
      targetType: "case",
      targetId: null,
      targetLabel: `${users.length} account${users.length === 1 ? "" : "s"}`,
      reason,
      details: {
        accounts: users.map((row) => ({ id: Number(row.id), username: row.username })),
        suspended: toSuspend.map((row) => Number(row.id)),
        release_shares: releaseShares,
        release_at: releaseAt ? releaseAt.toISOString() : null,
        shares_released: round(totalShares, 4),
        stocks: stockPlans.map(({ asset, shares, plan }) => ({ asset_id: Number(asset.id), symbol: asset.symbol, shares: round(shares, 4), held_before: num(asset.circulating_supply), held_after: plan.heldAfter })),
        // Everything needed to put a holding back by hand if an account is cleared later.
        holdings: holdings.map((row) => ({ user_id: Number(row.user_id), asset_id: Number(row.asset_id), symbol: symbolOf.get(Number(row.asset_id)), quantity: num(row.quantity), avg_cost_basis: num(row.avg_cost_basis) })),
        orders_cancelled: orders.map((row) => ({ id: Number(row.id), user_id: Number(row.user_id), symbol: row.symbol, side: row.side, quantity: num(row.requested_quantity), held_cash: num(row.held_cash) })),
      },
    });

    // Queued orders: cancelled, and whatever a buy held goes back to the account's Cash.
    if (orders.length) {
      const { rows: cancelled } = await client.query(
        `UPDATE market.trade_orders SET status = 'cancelled', updated_at = now()
         WHERE id = ANY($1::bigint[]) AND status = 'pending'
         RETURNING id, user_id, asset_id, side, requested_quantity, held_cash, status, updated_at`,
        [orders.map((row) => row.id)]
      );
      for (const order of cancelled) await trading.releaseOrderHold(client, order);
    }

    // Shares: each holding goes, with a ledger row, and each stock's held count drops; the stock's holds
    // say when they're for sale again (marketSupply.holdsAfterFill, as for a sale).
    for (const row of holdings) {
      await client.query(`DELETE FROM market.portfolio_holdings WHERE user_id = $1 AND asset_id = $2`, [row.user_id, row.asset_id]);
      await client.query(
        `INSERT INTO market.ledger_entries (user_id, asset_id, entry_type, quantity_delta, cash_delta, credit_delta, reference_type, reference_id)
         VALUES ($1, $2, $3, $4, 0, 0, 'admin_action', $5)`,
        [row.user_id, row.asset_id, RELEASE_ENTRY, -num(row.quantity), action.id]
      );
    }
    for (const { asset, shares, plan } of stockPlans) await supply.moveShares(client, asset.id, -shares, plan.holds);

    // The ban: permanent, with the reason they'll see; every session signed out.
    if (toSuspend.length) {
      await client.query(
        `UPDATE market.users
         SET suspended_at = now(), suspended_until = NULL, suspension_reason = $2, suspended_by = $3, updated_at = now()
         WHERE id = ANY($1::bigint[])`,
        [toSuspend.map((row) => row.id), reason, actor.id]
      );
    }
    const { rows: revoked } = toSuspend.length
      ? await client.query(
          `UPDATE market.user_sessions SET revoked_at = now() WHERE user_id = ANY($1::bigint[]) AND revoked_at IS NULL RETURNING user_id`,
          [toSuspend.map((row) => row.id)]
        )
      : { rows: [] };
    const revokedBy = new Map();
    for (const row of revoked) revokedBy.set(Number(row.user_id), (revokedBy.get(Number(row.user_id)) || 0) + 1);
    const releasedBy = new Map();
    for (const row of holdings) releasedBy.set(Number(row.user_id), (releasedBy.get(Number(row.user_id)) || 0) + num(row.quantity));
    for (const row of toSuspend) {
      await logAction(client, {
        actor,
        action: "user.suspend",
        targetType: "user",
        targetId: row.id,
        targetLabel: row.username,
        reason,
        details: { duration: "permanent", until: null, sessions_revoked: revokedBy.get(Number(row.id)) || 0, via: "alt.enforce", case_action_id: Number(action.id), shares_released: round(releasedBy.get(Number(row.id)) || 0, 4) },
      });
    }

    await client.query("COMMIT");
    outcome = {
      result: {
        action_id: Number(action.id),
        noop: false,
        suspended: toSuspend.length,
        already_suspended: users.length - toSuspend.length,
        sessions_revoked: revoked.length,
        orders_cancelled: orders.length,
        cash_released: round(cashReleased),
        shares_released: round(totalShares, 4),
        release_at: releaseAt ? releaseAt.toISOString() : null,
        stocks: stockPlans.map(({ asset, shares, plan }) => ({ symbol: asset.symbol, shares: round(shares, 4), for_sale_after: round(plan.forSaleAfter, 4) })),
        accounts: users.map((row) => ({ id: Number(row.id), username: usernameOf.get(Number(row.id)) })),
      },
      after: {
        revokedUserIds: [...revokedBy.keys()],
        assetIds: stockPlans.map(({ asset }) => Number(asset.id)),
        cancelledOrders: orders.map((row) => ({ id: Number(row.id), user_id: Number(row.user_id), asset_id: Number(row.asset_id), side: row.side })),
      },
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    // 55P03: a row the live order batch (or a tick) was holding; try again in a moment.
    if (error?.code === "55P03") throw caseError("market_busy");
    throw error;
  } finally {
    client.release();
  }

  // An order the accounts queued while the action ran (before the suspension was visible) is cancelled
  // too, so nothing of theirs fills in the next batch. The action itself has already landed, so a
  // failure here is reported rather than thrown.
  try {
    const { rows: stragglers } = await pool.query(`SELECT id FROM market.trade_orders WHERE user_id = ANY($1::bigint[]) AND status = 'pending'`, [ids]);
    for (const row of stragglers) {
      const cancelled = await cancelStraggler(pool, row.id);
      if (!cancelled) continue;
      outcome.result.orders_cancelled += 1;
      outcome.after.cancelledOrders.push({ id: Number(cancelled.id), user_id: Number(cancelled.user_id), asset_id: Number(cancelled.asset_id), side: cancelled.side });
    }
  } catch (error) {
    outcome.result.straggler_error = String(error?.code || error?.message || error);
  }
  return outcome;
}

/** Cancels one queued order and gives back what it held; null if it was no longer queued. */
async function cancelStraggler(pool, orderId) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE market.trade_orders SET status = 'cancelled', updated_at = now() WHERE id = $1 AND status = 'pending'
       RETURNING id, user_id, asset_id, side, held_cash`,
      [orderId]
    );
    if (rows[0]) await trading.releaseOrderHold(client, rows[0]);
    await client.query("COMMIT");
    return rows[0] || null;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { EVIDENCE_DAYS, MAX_ACCOUNTS, RELEASE_ENTRY, caseReport, confirmPhrase, enforce, parseAccountList, releasePlan };
