// Alt watch (the admin page at /admin/alt-watch, behind the `alt-watch` flag): accounts that look like
// one player, grouped, and ranked by how much value moved between them.
//
// Evidence comes in kinds. Two accounts are linked only when two *different* kinds tie them together,
// so no single coincidence makes a group:
// - place: they shared an IP address (ipHash.js) or a device id (deviceId.js). One kind, not two: a
//   family computer gives both and nothing else. A shared IP alone is common (homes, dorms, carriers).
//   Device ids count only while recording is on (DEVICE_COOKIE): while it's off, the hashes already
//   stored aren't read at all, so this is a shared IP and nothing else.
// - orders: they ordered the same stock on the same side within 2 minutes of each other, again and
//   again, more than 10 minutes from a tick. Everyone crowds the scarce stocks around a tick (held
//   shares come back and the 180-share window resets), so those moments don't count.
// - handoff: one sold a stock and the other bought about as many straight after (within 20 minutes),
//   or right after the next tick, when the supply hold puts the shares back. Only when few others
//   bought then, and when much of the seller's selling went to that buyer, so a busy trader who buys
//   at every tick doesn't collect hand-offs from everyone.
// - sessions: they signed in within 5 minutes of each other, again and again (switching accounts).
// - lookalike: the same username stem, or the same inbox name at the same email domain. A rare email
//   domain shared with nothing else is only a detail: a school or a small provider gives one to everyone
//   on its network, so with a shared IP it would just be a shared IP twice.
// - credit: Credit moved between them in the side modes: card exchange sales and direct trades, staked
//   duels (forfeits count), or opposite bets in the same prediction pools.
//
// Pairs with only one kind are leads, listed apart from the groups (a shared IP alone isn't listed:
// People and Exchange review show those). Holdings are the impact column and a tiebreak, never a link:
// several big holders of the same full stock is normal.
//
// Nothing here returns an IP hash, a device hash, an email or a name stem. Read-only.

const { ipHashingEnabled } = require("./ipHash");
const { deviceRecordingEnabled } = require("./deviceId");
const { activeSuspensionSql } = require("./moderation");

const RULES = Object.freeze({
  // orders
  orderGapSeconds: 120,
  tickQuietMinutes: 10,
  ordersMin: 5,
  ordersRatio: 0.3,
  ordersStrongMin: 8,
  ordersStrongRatio: 0.5,
  ordersStrongStocks: 3,
  // hand-offs
  handoffMinShares: 10,
  handoffMin: 2,
  handoffSellerShare: 0.3,
  handoffOtherBuyers: 3,
  // sessions
  sessionGapSeconds: 300,
  sessionMin: 3,
  sessionDays: 60,
  // credit
  salesMin: 3,
  tradesMin: 2,
  duelsMin: 3,
  poolsMin: 3,
  creditAmount: 5000,
  // lookalike
  stemMinLength: 4,
  rareDomainMax: 15,
  // holdings shown
  holdingPct: 5,
  fullPct: 80,
});

// Big email providers: a shared one says nothing.
const COMMON_DOMAINS = [
  "gmail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me",
  "protonmail.com", "aol.com", "gmx.com", "gmx.de", "mail.com", "yandex.com", "yandex.ru", "qq.com", "163.com",
  "naver.com", "hotmail.co.uk", "yahoo.co.jp", "outlook.jp", "msn.com", "pm.me", "tutanota.com", "zoho.com",
];

const KINDS = ["credit", "handoff", "orders", "sessions", "place", "lookalike"];
const num = (value) => (value === null || value === undefined ? 0 : Number(value));
const round = (value, places = 0) => Math.round(num(value) * 10 ** places) / 10 ** places;

// Whether an order (alias t, column requested_at) was placed within tickQuietMinutes of a tick
// (03:00, 09:00, 15:00, 21:00 New York): minutes since 03:00, modulo the six-hour window.
const nearTickSql = (alias) => `(
  SELECT least(m, 360 - m) <= ${RULES.tickQuietMinutes}
  FROM (SELECT mod((extract(hour FROM ${alias}.requested_at AT TIME ZONE 'America/New_York') * 60
         + extract(minute FROM ${alias}.requested_at AT TIME ZONE 'America/New_York'))::int + 1260, 360) AS m) z)`;

// The first tick strictly after a fill (alias f, column ts), as a timestamptz.
const nextTickSql = (alias) => `((date_trunc('day', ${alias}.ts AT TIME ZONE 'America/New_York') + interval '3 hours'
  + (floor(extract(epoch FROM (${alias}.ts AT TIME ZONE 'America/New_York')
      - (date_trunc('day', ${alias}.ts AT TIME ZONE 'America/New_York') + interval '3 hours')) / 21600) + 1)
    * interval '6 hours') AT TIME ZONE 'America/New_York')`;

// Shared IPs, and shared device ids only when `device` is true: with it false the device columns
// aren't in the query at all.
const placeSql = ({ device }) => `
  WITH ip AS (
    SELECT id AS user_id, signup_ip_hash AS h FROM market.users WHERE signup_ip_hash IS NOT NULL
    UNION SELECT user_id, last_ip_hash FROM market.user_sessions WHERE last_ip_hash IS NOT NULL
  ),${device ? `
  dev AS (
    SELECT id AS user_id, signup_device_hash AS h FROM market.users WHERE signup_device_hash IS NOT NULL
    UNION SELECT user_id, last_device_hash FROM market.user_sessions WHERE last_device_hash IS NOT NULL
  ),` : ""}
  pairs AS (
    SELECT DISTINCT a.user_id AS x, b.user_id AS y, 'ip' AS src FROM ip a JOIN ip b ON b.h = a.h AND b.user_id > a.user_id${device ? `
    UNION
    SELECT DISTINCT a.user_id, b.user_id, 'device' FROM dev a JOIN dev b ON b.h = a.h AND b.user_id > a.user_id` : ""}
  )
  SELECT x, y, bool_or(src = 'ip') AS ip, bool_or(src = 'device') AS device FROM pairs GROUP BY x, y
`;

const ORDERS_SQL = `
  WITH o AS (
    SELECT t.user_id, t.asset_id, t.side, t.requested_at,
           floor(extract(epoch FROM t.requested_at) / ${RULES.orderGapSeconds})::bigint AS bucket,
           ${nearTickSql("t")} AS near_tick
    FROM market.trade_orders t
    WHERE t.requested_at > now() - make_interval(days => $1) AND t.status IN ('filled', 'pending')
  ),
  n AS (SELECT user_id, count(*) AS orders FROM o GROUP BY user_id),
  pairs AS (
    SELECT a.user_id AS x, b.user_id AS y,
           count(DISTINCT (a.asset_id, a.bucket)) AS together,
           count(DISTINCT a.asset_id) AS stocks,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(extract(epoch FROM b.requested_at - a.requested_at))) AS median_gap_s
    FROM o a
    CROSS JOIN (VALUES (-1), (0), (1)) d(off)
    JOIN o b ON b.asset_id = a.asset_id AND b.side = a.side AND b.bucket = a.bucket + d.off
            AND b.user_id > a.user_id
            AND abs(extract(epoch FROM b.requested_at - a.requested_at)) <= ${RULES.orderGapSeconds}
    WHERE NOT a.near_tick AND NOT b.near_tick
    GROUP BY a.user_id, b.user_id
  )
  SELECT p.x, p.y, p.together, p.stocks, p.median_gap_s, nx.orders AS x_orders, ny.orders AS y_orders
  FROM pairs p JOIN n nx ON nx.user_id = p.x JOIN n ny ON ny.user_id = p.y
  WHERE p.together >= ${RULES.ordersMin} AND p.together::numeric / least(nx.orders, ny.orders) >= ${RULES.ordersRatio}
`;

const HANDOFF_SQL = `
  WITH sells AS (
    SELECT f.id, f.user_id, f.asset_id, f.ts, f.quantity, ${nextTickSql("f")} AS next_tick
    FROM market.trade_fills f
    WHERE f.side = 'sell' AND f.quantity >= ${RULES.handoffMinShares} AND f.ts > now() - make_interval(days => $1)
  ),
  buys AS (
    SELECT user_id, asset_id, ts, quantity, price FROM market.trade_fills
    WHERE side = 'buy' AND ts > now() - make_interval(days => $1 + 1)
  ),
  hits AS (
    SELECT s.id AS sell_id, s.user_id AS seller, b.user_id AS buyer, s.asset_id, least(s.quantity, b.quantity) AS moved, b.price,
           CASE WHEN b.ts < s.ts + interval '20 minutes' THEN s.ts ELSE s.next_tick END AS from_at,
           CASE WHEN b.ts < s.ts + interval '20 minutes' THEN s.ts + interval '20 minutes' ELSE s.next_tick + interval '40 minutes' END AS to_at
    FROM sells s
    JOIN buys b ON b.asset_id = s.asset_id AND b.user_id <> s.user_id
     AND b.quantity BETWEEN 0.8 * s.quantity AND 1.25 * s.quantity
     AND ((b.ts >= s.ts AND b.ts < s.ts + interval '20 minutes')
          OR (b.ts >= s.next_tick AND b.ts < s.next_tick + interval '40 minutes'))
  ),
  quiet AS (
    SELECT DISTINCT ON (h.sell_id, h.buyer) h.sell_id, h.seller, h.buyer, h.moved, h.price
    FROM hits h
    WHERE (SELECT count(DISTINCT b2.user_id) FROM buys b2
            WHERE b2.asset_id = h.asset_id AND b2.ts >= h.from_at AND b2.ts < h.to_at AND b2.user_id <> h.seller) <= ${RULES.handoffOtherBuyers}
    ORDER BY h.sell_id, h.buyer, h.moved DESC
  ),
  seller_sells AS (SELECT user_id, count(*) AS sells FROM sells GROUP BY user_id)
  SELECT q.seller, q.buyer, count(*) AS hits, sum(q.moved) AS shares, sum(q.moved * q.price) AS value, ss.sells AS seller_sells
  FROM quiet q JOIN seller_sells ss ON ss.user_id = q.seller
  GROUP BY q.seller, q.buyer, ss.sells
  HAVING count(*) >= ${RULES.handoffMin} AND count(*)::numeric / ss.sells >= ${RULES.handoffSellerShare}
`;

const SESSIONS_SQL = `
  WITH s AS (
    SELECT user_id, created_at, floor(extract(epoch FROM created_at) / ${RULES.sessionGapSeconds})::bigint AS bucket
    FROM market.user_sessions
    WHERE created_at > now() - make_interval(days => greatest($1::int, ${RULES.sessionDays}))
  )
  SELECT a.user_id AS x, b.user_id AS y, count(*) AS times,
         percentile_cont(0.5) WITHIN GROUP (ORDER BY abs(extract(epoch FROM b.created_at - a.created_at))) AS median_gap_s
  FROM s a
  CROSS JOIN (VALUES (-1), (0), (1)) d(off)
  JOIN s b ON b.bucket = a.bucket + d.off AND b.user_id > a.user_id
          AND abs(extract(epoch FROM b.created_at - a.created_at)) <= ${RULES.sessionGapSeconds}
  GROUP BY 1, 2
  HAVING count(*) >= ${RULES.sessionMin}
`;

// Three equality joins (name stem, inbox stem at a domain, rare domain), so it scales with matches,
// not with every pair of accounts. Only flags come back: never a stem or a domain.
const LOOKALIKE_SQL = `
  WITH k AS (
    SELECT id, created_at,
           -- An admin's profile reset renames an account player_<id>: those don't look alike.
           CASE WHEN username ~ '^player_[0-9]+$' THEN NULL ELSE regexp_replace(lower(username), '[0-9_ ]+$', '') END AS name_stem,
           regexp_replace(split_part(email_normalized, '@', 1), '[0-9._-]+$', '') AS inbox_stem,
           split_part(email_normalized, '@', 2) AS domain
    FROM market.users
  ),
  rare AS (
    SELECT domain FROM k WHERE domain <> '' AND domain <> ALL($1::text[])
    GROUP BY domain HAVING count(*) BETWEEN 2 AND ${RULES.rareDomainMax}
  ),
  pairs AS (
    SELECT a.id AS x, b.id AS y, 'name' AS why, a.created_at AS a_at, b.created_at AS b_at
    FROM k a JOIN k b ON b.name_stem = a.name_stem AND b.id > a.id
    WHERE length(a.name_stem) >= ${RULES.stemMinLength}
    UNION ALL
    SELECT a.id, b.id, 'inbox', a.created_at, b.created_at
    FROM k a JOIN k b ON b.inbox_stem = a.inbox_stem AND b.domain = a.domain AND b.id > a.id
    WHERE length(a.inbox_stem) >= ${RULES.stemMinLength} AND a.domain <> ''
    UNION ALL
    SELECT a.id, b.id, 'domain', a.created_at, b.created_at
    FROM k a JOIN rare r ON r.domain = a.domain JOIN k b ON b.domain = a.domain AND b.id > a.id
  )
  SELECT x, y, bool_or(why = 'name') AS name, bool_or(why = 'inbox') AS inbox, bool_or(why = 'domain') AS domain,
         round(abs(extract(epoch FROM max(b_at) - max(a_at))) / 60) AS minutes_apart
  FROM pairs GROUP BY x, y
`;

// One row per pair and source. net_to_y: Credit that ended up with y (negative: with x).
const CREDIT_SQL = `
  SELECT least(buyer_id, seller_id) AS x, greatest(buyer_id, seller_id) AS y, 'sales' AS source,
         count(*) AS n, sum(price) AS amount,
         sum(CASE WHEN seller_id > buyer_id THEN price ELSE -price END) AS net_to_y, 0 AS forfeits
  FROM games.card_sales
  WHERE created_at > now() - make_interval(days => $1) AND buyer_id IS NOT NULL AND seller_id IS NOT NULL AND buyer_id <> seller_id
  GROUP BY 1, 2
  UNION ALL
  SELECT least(from_user_id, to_user_id), greatest(from_user_id, to_user_id), 'trades',
         count(*), sum(abs(COALESCE((give_json->>'cash')::numeric, 0) - COALESCE((ask_json->>'cash')::numeric, 0))),
         sum(CASE WHEN to_user_id > from_user_id THEN 1 ELSE -1 END
             * (COALESCE((give_json->>'cash')::numeric, 0) - COALESCE((ask_json->>'cash')::numeric, 0))), 0
  FROM games.card_trades
  WHERE status = 'accepted' AND responded_at > now() - make_interval(days => $1)
  GROUP BY 1, 2
  UNION ALL
  SELECT a.user_id, b.user_id, 'duels', count(DISTINCT a.match_id), sum(abs(b.payout_cash - a.payout_cash)),
         sum(b.payout_cash - a.payout_cash),
         count(*) FILTER (WHERE a.outcome = 'forfeit' OR b.outcome = 'forfeit')
  FROM games.pvp_match_players a
  JOIN games.pvp_match_players b ON b.match_id = a.match_id AND b.user_id > a.user_id
  JOIN games.pvp_matches m ON m.id = a.match_id
  WHERE m.stake_cash > 0 AND m.created_at > now() - make_interval(days => $1)
  GROUP BY 1, 2
  UNION ALL
  SELECT a.user_id, b.user_id, 'pools', count(DISTINCT a.market_id), sum(least(a.stake, b.stake)), 0, 0
  FROM market.prediction_pool_stakes a
  JOIN market.prediction_pool_stakes b ON b.market_id = a.market_id AND b.outcome_id <> a.outcome_id AND b.user_id > a.user_id
  WHERE a.created_at > now() - make_interval(days => $1)
  GROUP BY 1, 2
`;

/** Turns the credit query's rows into one piece of evidence per pair that passes a threshold. */
function creditEvidence(rows, rules = RULES) {
  const byPair = new Map();
  for (const row of rows) {
    const key = `${row.x}:${row.y}`;
    if (!byPair.has(key)) byPair.set(key, { x: Number(row.x), y: Number(row.y), kind: "credit", sources: {}, value: 0, net_to_y: 0 });
    const entry = byPair.get(key);
    const n = num(row.n);
    const amount = round(row.amount, 2);
    const net = round(row.net_to_y, 2);
    const forfeits = num(row.forfeits);
    const counts =
      (row.source === "sales" && (n >= rules.salesMin || amount >= rules.creditAmount)) ||
      (row.source === "trades" && (n >= rules.tradesMin || Math.abs(net) >= rules.creditAmount)) ||
      (row.source === "duels" && (n >= rules.duelsMin || forfeits >= 1)) ||
      (row.source === "pools" && n >= rules.poolsMin);
    if (!counts) continue;
    entry.sources[row.source] = { n, amount, ...(row.source === "duels" ? { forfeits } : {}) };
    // Value moved: what was paid in sales, the Credit a trade or duel left on one side. Opposite pool
    // bets only show intent (the pool decides who wins), so they add nothing.
    if (row.source === "sales") entry.value += amount;
    if (row.source === "trades" || row.source === "duels") entry.value += Math.abs(net);
    if (row.source !== "pools") entry.net_to_y += net;
  }
  return [...byPair.values()]
    .filter((entry) => Object.keys(entry.sources).length)
    .map(({ net_to_y: net, ...entry }) => ({ ...entry, value: round(entry.value, 2), to: net > 0 ? entry.y : net < 0 ? entry.x : null }));
}

/**
 * Every piece of evidence for the last `days` days: [{ x, y, kind, value, ...details }], x < y.
 * `device` says whether to read device ids (off: shared IPs are the only place evidence).
 */
async function gatherEvidence(db, { days, device = deviceRecordingEnabled() }) {
  // One after another: on a single client (altWatch's read-only transaction) pg would queue them anyway.
  const place = (await db.query(placeSql({ device }))).rows;
  const orders = (await db.query(ORDERS_SQL, [days])).rows;
  const handoffs = (await db.query(HANDOFF_SQL, [days])).rows;
  const sessions = (await db.query(SESSIONS_SQL, [days])).rows;
  const lookalike = (await db.query(LOOKALIKE_SQL, [COMMON_DOMAINS])).rows;
  const credit = (await db.query(CREDIT_SQL, [days])).rows;
  const evidence = [];
  for (const row of place) evidence.push({ x: Number(row.x), y: Number(row.y), kind: "place", ip: Boolean(row.ip), device: Boolean(row.device), value: 0 });
  for (const row of orders) {
    const together = num(row.together);
    const ratio = round(together / Math.min(num(row.x_orders), num(row.y_orders)), 2);
    evidence.push({
      x: Number(row.x), y: Number(row.y), kind: "orders", value: 0,
      together, stocks: num(row.stocks), ratio, median_gap_s: round(row.median_gap_s),
      strong: together >= RULES.ordersStrongMin && ratio >= RULES.ordersStrongRatio && num(row.stocks) >= RULES.ordersStrongStocks,
    });
  }
  // A hand-off has a direction; the pair keeps each direction's numbers.
  const handoffPairs = new Map();
  for (const row of handoffs) {
    const seller = Number(row.seller);
    const buyer = Number(row.buyer);
    const x = Math.min(seller, buyer);
    const y = Math.max(seller, buyer);
    const key = `${x}:${y}`;
    if (!handoffPairs.has(key)) handoffPairs.set(key, { x, y, kind: "handoff", value: 0, directions: [] });
    const entry = handoffPairs.get(key);
    entry.directions.push({ from: seller, to: buyer, times: num(row.hits), shares: round(row.shares, 2), seller_share: round(num(row.hits) / num(row.seller_sells), 2) });
    entry.value = round(entry.value + num(row.value), 2);
  }
  evidence.push(...handoffPairs.values());
  for (const row of sessions) evidence.push({ x: Number(row.x), y: Number(row.y), kind: "sessions", value: 0, times: num(row.times), median_gap_s: round(row.median_gap_s) });
  for (const row of lookalike) {
    if (!row.name && !row.inbox) continue; // a shared uncommon domain alone isn't evidence (see the top)
    evidence.push({ x: Number(row.x), y: Number(row.y), kind: "lookalike", value: 0, name: Boolean(row.name), inbox: Boolean(row.inbox), domain: Boolean(row.domain), minutes_apart: num(row.minutes_apart) });
  }
  evidence.push(...creditEvidence(credit));
  return evidence;
}

/** Whether a pair with just this one piece of evidence is worth listing as a lead. */
function leadWorthy(item) {
  if (item.kind === "place") return item.device; // a shared IP alone is everywhere; People shows those
  return true;
}

function unionFind() {
  const parent = new Map();
  const find = (id) => {
    if (!parent.has(id)) parent.set(id, id);
    while (parent.get(id) !== id) {
      parent.set(id, parent.get(parent.get(id)));
      id = parent.get(id);
    }
    return id;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(Math.max(ra, rb), Math.min(ra, rb));
  };
  const sets = () => {
    const out = new Map();
    for (const id of parent.keys()) {
      const root = find(id);
      if (!out.has(root)) out.set(root, []);
      out.get(root).push(id);
    }
    return [...out.values()].map((ids) => ids.sort((a, b) => a - b));
  };
  return { find, union, sets };
}

const linkOf = (pair) => ({
  a: pair.x,
  b: pair.y,
  kinds: KINDS.filter((kind) => pair.items.has(kind)),
  evidence: Object.fromEntries(
    [...pair.items].map(([kind, item]) => {
      const { x: _x, y: _y, kind: _kind, ...details } = item;
      return [kind, details];
    })
  ),
});

function valueOf(links) {
  let credit = 0;
  let handoffShares = 0;
  let handoffValue = 0;
  for (const link of links) {
    if (link.evidence.credit) credit += num(link.evidence.credit.value);
    if (link.evidence.handoff) {
      handoffValue += num(link.evidence.handoff.value);
      handoffShares += link.evidence.handoff.directions.reduce((sum, d) => sum + num(d.shares), 0);
    }
  }
  return { credit: round(credit, 2), handoff_shares: round(handoffShares, 2), handoff_value: round(handoffValue, 2), total: round(credit + handoffValue, 2) };
}

/**
 * The rule, in one pure function. `evidence` is gatherEvidence's list; `holdings` maps an account id to
 * [{ symbol, quantity, max_supply, circulating_supply }]. Returns { groups, leads }, each entry
 * { ids, links, value_moved, holdings }, groups and leads ranked by value moved, then by how many kinds
 * of evidence, then by the biggest share of a full stock they hold.
 */
function buildReport(evidence, { holdings = new Map(), rules = RULES } = {}) {
  const pairs = new Map();
  for (const item of evidence) {
    const x = Math.min(item.x, item.y);
    const y = Math.max(item.x, item.y);
    if (x === y) continue;
    const key = `${x}:${y}`;
    if (!pairs.has(key)) pairs.set(key, { x, y, items: new Map() });
    const pair = pairs.get(key);
    const prior = pair.items.get(item.kind);
    // place can arrive as an IP row and a device row; keep both flags.
    pair.items.set(item.kind, prior && item.kind === "place" ? { ...prior, ip: prior.ip || item.ip, device: prior.device || item.device } : { ...item, x, y });
  }

  const linked = unionFind();
  for (const pair of pairs.values()) if (pair.items.size >= 2) linked.union(pair.x, pair.y);
  const groupSets = [];
  const groupOf = new Map();
  // The union-find only ever saw accounts joined by two-kind pairs, so every set is a group.
  for (const ids of linked.sets()) {
    if (ids.length < 2) continue;
    groupSets.push(ids);
    for (const id of ids) groupOf.set(id, groupSets.length - 1);
  }

  const holdingsOf = (ids) => {
    const bySymbol = new Map();
    for (const id of ids) {
      for (const h of holdings.get(id) || []) {
        const entry = bySymbol.get(h.symbol) || { symbol: h.symbol, quantity: 0, max_supply: num(h.max_supply), circulating_supply: num(h.circulating_supply) };
        entry.quantity += num(h.quantity);
        bySymbol.set(h.symbol, entry);
      }
    }
    return [...bySymbol.values()]
      .filter((h) => h.max_supply > 0)
      .map((h) => ({ symbol: h.symbol, pct_of_max: round((100 * h.quantity) / h.max_supply, 1), stock_pct_full: round((100 * h.circulating_supply) / h.max_supply, 1) }))
      .filter((h) => h.pct_of_max >= rules.holdingPct)
      .sort((a, b) => b.pct_of_max - a.pct_of_max)
      .slice(0, 6);
  };
  const fullShare = (list) => Math.max(0, ...list.filter((h) => h.stock_pct_full >= rules.fullPct).map((h) => h.pct_of_max));
  const kindsOf = (links) => new Set(links.flatMap((link) => link.kinds)).size;
  const rank = (a, b) => b.value_moved.total - a.value_moved.total || kindsOf(b.links) - kindsOf(a.links) || fullShare(b.holdings) - fullShare(a.holdings) || a.ids[0] - b.ids[0];

  const groups = groupSets.map((ids) => {
    const members = new Set(ids);
    const links = [...pairs.values()].filter((p) => members.has(p.x) && members.has(p.y)).map(linkOf);
    return { ids, links, value_moved: valueOf(links), holdings: holdingsOf(ids) };
  });

  // Leads: one-kind pairs outside the groups, clustered per kind (one account taking hand-offs from
  // several others is one lead, not several).
  const leadPairs = [...pairs.values()].filter((p) => p.items.size === 1 && !(groupOf.has(p.x) && groupOf.get(p.x) === groupOf.get(p.y)));
  const leads = [];
  for (const kind of KINDS) {
    const ofKind = leadPairs.filter((p) => p.items.has(kind) && leadWorthy(p.items.get(kind)));
    if (!ofKind.length) continue;
    const clusters = unionFind();
    for (const p of ofKind) clusters.union(p.x, p.y);
    for (const ids of clusters.sets()) {
      const members = new Set(ids);
      const links = ofKind.filter((p) => members.has(p.x) && members.has(p.y)).map(linkOf);
      leads.push({ kind, ids, links, value_moved: valueOf(links), holdings: holdingsOf(ids) });
    }
  }

  const rankLeads = (a, b) => b.value_moved.total - a.value_moved.total || KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind) || fullShare(b.holdings) - fullShare(a.holdings) || b.ids.length - a.ids.length || a.ids[0] - b.ids[0];
  return { groups: groups.sort(rank), leads: leads.sort(rankLeads) };
}

const cache = new Map();
const CACHE_MS = 60_000;

/**
 * The page's data: { days, generated_at, ip_linking, device_linking, ip_accounts, device_accounts,
 * rules, groups, leads }, each group or lead with its accounts spelled out. While device recording is
 * off, device_linking is false, device_accounts is null and no device hash is read. Cached for a
 * minute per window; `fresh` skips the cache.
 */
async function altWatch(pool, { days = 30, fresh = false } = {}) {
  const window = Math.min(90, Math.max(1, Math.floor(Number(days) || 30)));
  const device = deviceRecordingEnabled();
  const key = `${window}:${device}`;
  const cached = cache.get(key);
  if (!fresh && cached && Date.now() - cached.at < CACHE_MS) return cached.value;

  const client = await pool.connect();
  let value;
  try {
    await client.query("BEGIN READ ONLY");
    await client.query("SET LOCAL statement_timeout = '20s'");
    // The timeout covers each query.
    const evidence = await gatherEvidence(client, { days: window, device });
    const ids = [...new Set(evidence.flatMap((item) => [item.x, item.y]))];
    const { rows: users } = await client.query(
        `SELECT u.id, u.username, u.created_at, u.email_verified, u.exchange_frozen_at, ${activeSuspensionSql("u")} AS suspended,
                (SELECT max(s.last_seen_at) FROM market.user_sessions s WHERE s.user_id = u.id) AS last_seen_at
         FROM market.users u WHERE u.id = ANY($1::bigint[])`,
        [ids]
    );
    const { rows: held } = await client.query(
        `SELECT h.user_id, a.symbol, h.quantity, a.max_supply, a.circulating_supply
         FROM market.portfolio_holdings h JOIN market.market_assets a ON a.id = h.asset_id
         WHERE h.user_id = ANY($1::bigint[]) AND h.quantity > 0`,
        [ids]
    );
    const { rows: coverage } = await client.query(`
        SELECT (SELECT count(DISTINCT user_id) FROM (
                  SELECT id AS user_id FROM market.users WHERE signup_ip_hash IS NOT NULL
                  UNION SELECT user_id FROM market.user_sessions WHERE last_ip_hash IS NOT NULL) t) AS ip_accounts${device ? `,
               (SELECT count(DISTINCT user_id) FROM (
                  SELECT id AS user_id FROM market.users WHERE signup_device_hash IS NOT NULL
                  UNION SELECT user_id FROM market.user_sessions WHERE last_device_hash IS NOT NULL) t) AS device_accounts` : ""}
      `);
    await client.query("COMMIT");

    const holdings = new Map();
    for (const row of held) {
      const id = Number(row.user_id);
      if (!holdings.has(id)) holdings.set(id, []);
      holdings.get(id).push(row);
    }
    const accountById = new Map(
      users.map((row) => [
        Number(row.id),
        {
          id: Number(row.id),
          username: row.username,
          created_at: row.created_at,
          email_verified: Boolean(row.email_verified),
          suspended: Boolean(row.suspended),
          exchange_frozen: Boolean(row.exchange_frozen_at),
          last_seen_at: row.last_seen_at || null,
        },
      ])
    );
    const spell = ({ ids: members, ...rest }) => ({ ...rest, accounts: members.map((id) => accountById.get(id)).filter(Boolean) });
    const report = buildReport(evidence, { holdings });
    value = {
      days: window,
      generated_at: new Date().toISOString(),
      ip_linking: ipHashingEnabled(),
      device_linking: device,
      ip_accounts: num(coverage[0]?.ip_accounts),
      device_accounts: device ? num(coverage[0]?.device_accounts) : null,
      rules: RULES,
      groups: report.groups.map(spell),
      leads: report.leads.map(spell),
    };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  cache.set(key, { at: Date.now(), value });
  return value;
}

module.exports = { COMMON_DOMAINS, KINDS, RULES, altWatch, buildReport, creditEvidence, gatherEvidence, placeSql };
