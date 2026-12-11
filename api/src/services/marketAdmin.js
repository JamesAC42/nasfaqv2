const { getStarterCash } = require("./trading");
const { getStarterCredit } = require("./portfolioCash");

const DEFAULT_MAX_SUPPLY = 10_000;
// Circulating = shares players hold (nobody at listing); the weekly evaluation sets max shares.
const DEFAULT_INITIAL_CIRCULATING_SUPPLY = 0;
const DEFAULT_BASE_EMISSION = 0;
// A new stock's spread: the market package's while it's on (marketPackage.js), the old 4% otherwise.
const { listingSpreadBps } = require("./marketPackage");
const DEFAULT_MARKET_DATA_TIME_ZONE = "America/New_York";

function getQueryTimeZone() {
  const candidate = String(process.env.MARKET_DATA_TIMEZONE || process.env.SCRAPE_TIMEZONE || DEFAULT_MARKET_DATA_TIME_ZONE).trim();
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: candidate }).format(new Date());
    return candidate;
  } catch {
    return DEFAULT_MARKET_DATA_TIME_ZONE;
  }
}

function normalizeLetters(value) {
  return String(value || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z]/g, "");
}

function deriveSymbol(nameEnglish, nameShort) {
  const candidates = [nameEnglish, nameShort];

  for (const candidate of candidates) {
    const text = String(candidate || "").trim();
    if (!text) continue;

    const parts = text.split(/\s+/).filter(Boolean);
    const lastWord = parts.length ? parts[parts.length - 1] : text;
    const letters = normalizeLetters(lastWord) || normalizeLetters(text);
    if (!letters) continue;

    const noVowels = letters.replace(/[AEIOU]/g, "");
    const base = noVowels.length >= 3 ? noVowels.slice(0, 4) : letters.slice(0, 4);
    if (base) return base;
  }

  return null;
}

function deriveDisplayName(channel) {
  return channel.name_english || channel.name_short || channel.youtube_channel_id;
}

function computeLiquidityDepth(circulatingSupply) {
  return Math.max(2000, circulatingSupply * 1.0);
}

async function loadBootstrapChannels(client, { activeOnly = false } = {}) {
  const { rows } = await client.query(
    `
    SELECT
      c.youtube_channel_id,
      c.name_short,
      c.name_english,
      c.symbol AS channel_symbol,
      c.is_active,
      a.id AS asset_id,
      a.symbol AS asset_symbol,
      a.display_name AS asset_display_name
    FROM yt.youtube_channels c
    LEFT JOIN market.market_assets a ON a.youtube_channel_id = c.youtube_channel_id
    WHERE ($1::boolean IS FALSE OR c.is_active = true)
    ORDER BY c.name_short ASC, c.youtube_channel_id ASC
  `,
    [activeOnly]
  );

  return rows;
}

async function loadUsedSymbols(client) {
  const { rows } = await client.query(
    `
    SELECT symbol
    FROM market.market_assets
    ORDER BY symbol ASC
  `
  );
  return new Set(rows.map((row) => String(row.symbol || "").toUpperCase()).filter(Boolean));
}

function pickUniqueSymbol(preferred, usedSymbols) {
  const base = normalizeLetters(preferred) || "ASST";
  if (!usedSymbols.has(base)) {
    usedSymbols.add(base);
    return base;
  }

  for (let index = 2; index <= 9999; index += 1) {
    const suffix = String(index);
    const candidate = `${base.slice(0, Math.max(1, 4 - suffix.length))}${suffix}`;
    if (!usedSymbols.has(candidate)) {
      usedSymbols.add(candidate);
      return candidate;
    }
  }

  throw new Error(`unable_to_allocate_symbol_for_${base}`);
}

// A newly tracked talent starts as 'prelaunch' (visible, not tradable, outside settlement) until an
// IPO lists her (docs/market/ipo.md). A full rebuild recreates the existing market, so it lists them.
async function bootstrapAssetsWithClient(client, { activeOnly = true, syncExisting = true, newAssetStatus = "prelaunch" } = {}) {
  const channels = await loadBootstrapChannels(client, { activeOnly });
  const usedSymbols = await loadUsedSymbols(client);
  const created = [];
  const updated = [];

  for (const channel of channels) {
    const preferredSymbol = channel.asset_symbol || channel.channel_symbol || deriveSymbol(channel.name_english, channel.name_short);
    const displayName = deriveDisplayName(channel);

    if (!channel.asset_id) {
      const symbol = pickUniqueSymbol(preferredSymbol, usedSymbols);
      const circulatingSupply = DEFAULT_INITIAL_CIRCULATING_SUPPLY;
      const treasurySupply = DEFAULT_MAX_SUPPLY - circulatingSupply;
      const liquidityDepth = computeLiquidityDepth(circulatingSupply);

      const { rows } = await client.query(
        `
        INSERT INTO market.market_assets (
          youtube_channel_id,
          symbol,
          display_name,
          status,
          max_supply,
          circulating_supply,
          treasury_supply,
          base_emission,
          liquidity_depth,
          spread_bps,
          updated_at
        ) VALUES ($1,$2,$3,$10,$4,$5,$6,$7,$8,$9,now())
        RETURNING id, youtube_channel_id, symbol, display_name
      `,
        [
          channel.youtube_channel_id,
          symbol,
          displayName,
          DEFAULT_MAX_SUPPLY,
          circulatingSupply,
          treasurySupply,
          DEFAULT_BASE_EMISSION,
          liquidityDepth,
          listingSpreadBps(),
          newAssetStatus === "active" ? "active" : "prelaunch",
        ]
      );

      created.push(rows[0]);
      continue;
    }

    if (!syncExisting) {
      continue;
    }

    const nextDisplayName = displayName;
    const nextSymbol = channel.asset_symbol || channel.channel_symbol || deriveSymbol(channel.name_english, channel.name_short);
    const symbolChanged = !channel.asset_symbol && nextSymbol;
    const displayChanged = nextDisplayName && nextDisplayName !== channel.asset_display_name;

    if (!symbolChanged && !displayChanged) {
      continue;
    }

    const resolvedSymbol = symbolChanged ? pickUniqueSymbol(nextSymbol, usedSymbols) : channel.asset_symbol;
    const { rows } = await client.query(
      `
      UPDATE market.market_assets
      SET
        symbol = $2,
        display_name = $3,
        updated_at = now()
      WHERE youtube_channel_id = $1
      RETURNING id, youtube_channel_id, symbol, display_name
    `,
      [channel.youtube_channel_id, resolvedSymbol, nextDisplayName]
    );

    updated.push(rows[0]);
  }

  return {
    active_only: activeOnly,
    sync_existing: syncExisting,
    created_count: created.length,
    updated_count: updated.length,
    created,
    updated,
  };
}

async function bootstrapAssets(pool, { activeOnly = true, syncExisting = true, newAssetStatus = "prelaunch" } = {}) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");
    const result = await bootstrapAssetsWithClient(client, { activeOnly, syncExisting, newAssetStatus });
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function checkInvariants(pool) {
  const client = await pool.connect();

  try {
    const [snapshotIssues, assetIssues, duplicateSymbols, settlementGaps] = await Promise.all([
      client.query(
        `
        SELECT
          'snapshot_complete_missing_fields' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.channel_daily_snapshots
        WHERE calculation_status = 'complete'
          AND (
            calculation_version IS NULL
            OR size_anchor_raw IS NULL
            OR view_signal IS NULL
            OR upload_signal IS NULL
            OR momentum_raw IS NULL
            OR momentum_multiplier IS NULL
            OR fundamental_value_raw IS NULL
            OR fundamental_value_smoothed IS NULL
          )
        UNION ALL
        SELECT
          'snapshot_negative_counts' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.channel_daily_snapshots
        WHERE subscriber_count < 0 OR view_count < 0 OR video_count < 0
      `
      ),
      client.query(
        `
        SELECT
          'asset_snapshot_pointer_mismatch' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.market_assets a
        LEFT JOIN market.channel_daily_snapshots s ON s.id = a.latest_snapshot_id
        WHERE a.latest_snapshot_id IS NOT NULL
          AND (
            s.id IS NULL
            OR s.youtube_channel_id <> a.youtube_channel_id
            OR s.snapshot_date <> a.latest_snapshot_date
            OR a.current_fair_value IS DISTINCT FROM s.fundamental_value_smoothed
            OR a.current_fair_value_raw IS DISTINCT FROM s.fundamental_value_raw
          )
        UNION ALL
        SELECT
          'asset_supply_invalid' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.market_assets
        WHERE treasury_supply < 0
          OR circulating_supply < 0
          -- over the max is expected while a buyback is running
          OR (circulating_supply + treasury_supply > max_supply AND trading_state <> 'buyback')
        UNION ALL
        SELECT
          'asset_held_mismatch' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.market_assets a
        WHERE abs(a.circulating_supply - COALESCE((SELECT SUM(h.quantity) FROM market.portfolio_holdings h WHERE h.asset_id = a.id), 0)) > 0.001
        UNION ALL
        SELECT
          'asset_quote_invalid' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.market_assets
        WHERE (current_bid_price IS NOT NULL AND current_ask_price IS NOT NULL AND current_bid_price > current_ask_price)
           OR current_mid_price < 0
           OR current_fair_value < 0
        UNION ALL
        SELECT
          'negative_holding_quantity' AS issue_type,
          COUNT(*)::BIGINT AS issue_count
        FROM market.portfolio_holdings
        WHERE quantity < 0 OR avg_cost_basis < 0
      `
      ),
      client.query(
        `
        SELECT symbol, COUNT(*)::BIGINT AS symbol_count
        FROM market.market_assets
        GROUP BY symbol
        HAVING COUNT(*) > 1
        ORDER BY symbol ASC
      `
      ),
      client.query(
        `
        SELECT
          r.market_date,
          COUNT(a.id)::BIGINT AS active_assets,
          COUNT(d.asset_id)::BIGINT AS settled_assets
        FROM market.market_settlement_runs r
        CROSS JOIN LATERAL (
          SELECT id
          FROM market.market_assets
          WHERE status = 'active'
        ) a
        LEFT JOIN market.asset_daily_market_state d
          ON d.asset_id = a.id
         AND d.market_date = r.market_date
        WHERE r.status = 'completed'
        GROUP BY r.market_date
        HAVING COUNT(d.asset_id) <> COUNT(a.id)
        ORDER BY r.market_date DESC
        LIMIT 20
      `
      ),
    ]);

    const issues = [...snapshotIssues.rows, ...assetIssues.rows]
      .map((row) => ({
        issue_type: row.issue_type,
        issue_count: Number(row.issue_count || 0),
      }))
      .filter((row) => row.issue_count > 0);

    return {
      ok: issues.length === 0 && duplicateSymbols.rows.length === 0 && settlementGaps.rows.length === 0,
      issues,
      duplicate_symbols: duplicateSymbols.rows,
      settlement_gaps: settlementGaps.rows,
    };
  } finally {
    client.release();
  }
}

async function getHistoricalMarketDateRange(pool, { activeOnly = true } = {}) {
  const queryTimeZone = getQueryTimeZone();
  const { rows } = await pool.query(
    `
    SELECT
      MIN(timezone($2, s.time)::date)::text AS min_date,
      MAX(timezone($2, s.time)::date)::text AS max_date
    FROM yt.youtube_channel_daily_stats s
    JOIN yt.youtube_channels c ON c.youtube_channel_id = s.youtube_channel_id
    WHERE ($1::boolean IS FALSE OR c.is_active = true)
  `,
    [activeOnly, queryTimeZone]
  );

  return {
    from: rows[0]?.min_date || null,
    to: rows[0]?.max_date || null,
  };
}

// A full reset: every player keeps their account (login, sessions, roles, profile, oshi, friends,
// chat, comments, articles), and loses everything they own or earned. The stocks themselves are
// kept, so everything linked to them survives (HoloNews tags, stock comments, oshi choices, card
// art); their prices, supply and history are cleared for a rebuild. IPO events and their listings
// stay (a scheduled IPO still happens); the subscriptions, paid in the old cash, go. Listed children
// first; tables a deployment doesn't have are skipped.
const RESET_TABLES = [
  // Stock trading and its history
  "market.trade_fills",
  "market.trade_orders",
  "market.live_order_batches",
  "market.ipo_subscriptions",
  "market.ledger_entries",
  "market.portfolio_holdings",
  "market.user_daily_net_worth",
  "market.user_networth_history",
  "market.user_leaderboard_current",
  "market.user_oshiboard_current",
  "market.user_trade_streaks",
  "market.daily_checkins",
  "market.user_achievements",
  "market.achievement_evaluation_runs",
  // Prices and settlement history (rebuilt from the YouTube data)
  "market.asset_price_events",
  "market.dividend_payouts",
  "market.weekly_asset_evaluations",
  "market.asset_buyback_late_shares",
  "market.asset_buybacks",
  "market.weekly_evaluations",
  "market.asset_daily_market_state",
  "market.daily_market_reports",
  "market.market_settlement_runs",
  "market.fair_value_growth",
  "market.asset_spread_changes",
  "market.fundamental_calculation_runs",
  "market.adjustment_sessions",
  "market.asset_adjustment_intervals",
  "market.channel_daily_snapshots",
  // Prediction markets, all of them (funded with the currency being reset)
  "content.prediction_market_comments",
  "market.prediction_resolution_proposals",
  "market.prediction_disputes",
  "market.prediction_limit_orders",
  "market.prediction_market_trades",
  "market.prediction_market_orders",
  "market.prediction_market_positions",
  "market.prediction_market_price_history",
  "market.prediction_market_events",
  "market.prediction_market_outcomes",
  "market.prediction_markets",
  // Games: the card exchange (escrowed copies and held bids go with it), then currencies,
  // cards, pulls, cosmetics, rewards, history
  "games.card_bids",
  "games.card_sales",
  "games.card_listings",
  "games.card_trades",
  "games.blackjack_bets",
  "games.blackjack_rounds",
  "games.pvp_match_players",
  "games.pvp_matches",
  "games.game_sessions",
  "games.gacha_pulls",
  "games.gacha_pity",
  "games.card_pulls",
  "games.user_card_showcase",
  "games.user_cards",
  "games.shard_ledger",
  "games.user_currencies",
  "games.user_equipped_cosmetics",
  "games.user_cosmetics",
  "games.user_reward_claims",
  "games.weekly_prize_payouts",
  "games.weekly_prize_settlements",
  // Notifications about all of the above (dividends, fills, wins, friend requests), and their pushes
  // still waiting to go out (push settings and devices stay)
  "market.push_queue",
  "market.notifications",
];

// With { community: true } (a fresh start before launch), what players wrote goes too: chat (and
// reports about it), comments, votes, likes, saves and article proposals. Moderation history (mutes,
// bans, the admin log), bug reports, friends and rivals stay.
const COMMUNITY_RESET_TABLES = [
  "chat.message_reports",
  "chat.messages",
  "chat.archived_messages",
  "content.article_comment_votes",
  "content.article_comments",
  "content.asset_comment_votes",
  "content.asset_comments",
  "content.article_likes",
  "content.article_saves",
  "content.news_article_proposal_votes",
  "content.news_article_proposals",
];

// A reset is for local and playtest databases. The API refuses it unless the deployment opts in with
// ALLOW_MARKET_RESET=true, so one click in the admin tools can't wipe a live market. Callers that
// check the target themselves (scripts/rebuild-market.js) pass { allowed: true }.
function isMarketResetAllowed(env = process.env) {
  return String(env.ALLOW_MARKET_RESET || "").trim().toLowerCase() === "true";
}

// `dryRun` does all of it and rolls back, so the counts in `cleared` are what a real reset removes.
async function resetMarketState(pool, { allowed = isMarketResetAllowed(), community = false, dryRun = false } = {}) {
  if (!allowed) {
    const error = new Error("market_reset_disabled");
    error.code = "market_reset_disabled";
    throw error;
  }
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    const tables = community ? [...COMMUNITY_RESET_TABLES, ...RESET_TABLES] : RESET_TABLES;
    const { rows: present } = await client.query(`SELECT name FROM unnest($1::text[]) AS name WHERE to_regclass(name) IS NOT NULL`, [tables]);
    const existing = new Set(present.map((row) => row.name));
    // Reaction avatars came from cards, which go.
    await client.query(`UPDATE market.users SET profile_reaction = NULL WHERE profile_reaction IS NOT NULL`);
    // Stocks stay; their snapshot pointers go before the snapshots do.
    await client.query(`UPDATE market.market_assets SET latest_snapshot_id = NULL, latest_snapshot_date = NULL`);
    const cleared = {};
    for (const table of tables) {
      if (!existing.has(table)) continue;
      const result = await client.query(`DELETE FROM ${table}`);
      cleared[table] = result.rowCount;
    }
    // Articles count their likes and saves; those rows just went.
    if (community && existing.has("content.article_likes")) {
      await client.query(`UPDATE content.articles SET likes = 0, saves = 0 WHERE likes <> 0 OR saves <> 0`);
    }

    // Prices and supply back to a new listing's; admin tuning (emission, spread, adjustment bounds) stays.
    await client.query(
      `
      UPDATE market.market_assets
      SET
        max_supply = $1::numeric,
        circulating_supply = $2::numeric,
        treasury_supply = $1::numeric - $2::numeric,
        supply_holds = '[]'::jsonb,
        liquidity_depth = $3::numeric,
        current_fair_value = NULL,
        current_fair_value_raw = NULL,
        current_mid_price = NULL,
        current_bid_price = NULL,
        current_ask_price = NULL,
        current_premium_pct = NULL,
        current_daily_emission = NULL,
        current_persistent_offset = 0,
        current_transient_offset = 0,
        trading_state = 'open',
        offsets_updated_at = now(),
        updated_at = now()
    `,
      [DEFAULT_MAX_SUPPLY, DEFAULT_INITIAL_CIRCULATING_SUPPLY, computeLiquidityDepth(DEFAULT_INITIAL_CIRCULATING_SUPPLY)]
    );
    // A market an admin paused stays paused (pause, reset, rebuild, check, reopen), as the rebuild
    // keeps it.
    await client.query(
      `
      UPDATE market.market_runtime_state
      SET
        trading_status = CASE WHEN trading_status = 'manual_closed' THEN trading_status ELSE 'open' END,
        active_phase = 'idle',
        trading_message = CASE WHEN trading_status = 'manual_closed' THEN trading_message ELSE NULL END,
        current_market_date = NULL,
        current_cycle_started_at = NULL,
        current_cycle_updated_at = NULL,
        last_settlement_market_date = NULL,
        last_settlement_completed_at = NULL,
        last_cycle_error = NULL,
        updated_at = now()
    `
    );

    const starterCash = getStarterCash();
    const starterCredit = getStarterCredit();
    await client.query(`DELETE FROM market.portfolio_cash_balances`);
    await client.query(
      `
      INSERT INTO market.portfolio_cash_balances (user_id, cash_balance, credit_balance, updated_at)
      SELECT id, $1, $2, now()
      FROM market.users
    `,
      [starterCash, starterCredit]
    );

    await client.query(dryRun ? "ROLLBACK" : "COMMIT");

    return {
      ok: true,
      dry_run: dryRun,
      starter_cash: starterCash,
      starter_credit: starterCredit,
      cleared,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  bootstrapAssets,
  bootstrapAssetsWithClient,
  checkInvariants,
  getHistoricalMarketDateRange,
  isMarketResetAllowed,
  resetMarketState,
};
