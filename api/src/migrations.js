const fs = require("node:fs");
const path = require("node:path");

const { applyGamesSchema } = require("./gamesSchema");
const { applyMahjongSchema } = require("./mahjongSchema");
const { applyPredictionsSchema } = require("./services/predictions/schema");
const { applyPoolsSchema } = require("./services/predictions/poolSchema");

// ── Plain Postgres (local dev without TimescaleDB) ─────────────────────────
// Production always has TimescaleDB. For a dev machine with a plain Postgres install, the schema
// still applies: the extension and compression settings are skipped, and the three Timescale
// functions the code uses get plain-SQL stand-ins (hypertables become ordinary tables).

async function timescaleAvailable(pool) {
  const { rows } = await pool.query(`SELECT 1 FROM pg_available_extensions WHERE name = 'timescaledb'`);
  return rows.length > 0;
}

function stripTimescale(sql) {
  return sql
    .replace(/CREATE EXTENSION IF NOT EXISTS timescaledb\s*;/gi, "-- timescaledb not available: skipped")
    .replace(/ALTER TABLE[^;]*?SET\s*\(\s*timescaledb\.compress[^;]*;/gis, "-- compression skipped (no timescaledb)");
}

async function installTimescaleStandIns(pool) {
  await pool.query(`
    CREATE OR REPLACE FUNCTION public.create_hypertable(relation TEXT, time_column_name TEXT, if_not_exists BOOLEAN DEFAULT FALSE,
      migrate_data BOOLEAN DEFAULT FALSE, chunk_time_interval INTERVAL DEFAULT NULL)
    RETURNS VOID LANGUAGE sql AS $$ SELECT NULL::VOID $$;

    CREATE OR REPLACE FUNCTION public.add_compression_policy(relation TEXT, compress_after INTERVAL)
    RETURNS INTEGER LANGUAGE sql AS $$ SELECT 0 $$;

    CREATE OR REPLACE FUNCTION public.time_bucket(bucket_width INTERVAL, ts TIMESTAMPTZ)
    RETURNS TIMESTAMPTZ LANGUAGE sql IMMUTABLE AS $$ SELECT date_bin(bucket_width, ts, TIMESTAMPTZ '2000-01-03 00:00:00+00') $$;

    CREATE OR REPLACE FUNCTION public.time_bucket(bucket_width INTERVAL, ts TIMESTAMP)
    RETURNS TIMESTAMP LANGUAGE sql IMMUTABLE AS $$ SELECT date_bin(bucket_width, ts, TIMESTAMP '2000-01-03 00:00:00') $$;

    CREATE OR REPLACE FUNCTION public.time_bucket(bucket_width INTERVAL, ts DATE)
    RETURNS DATE LANGUAGE sql IMMUTABLE AS $$ SELECT date_bin(bucket_width, ts::TIMESTAMP, TIMESTAMP '2000-01-03 00:00:00')::DATE $$;
  `);
}

async function applySchema(pool) {
  // Reuse the schema from the Go service so API and scraper stay aligned.
  const schemaPath = process.env.YT_SCHEMA_PATH
    ? path.resolve(process.env.YT_SCHEMA_PATH)
    : path.resolve(__dirname, "..", "..", "ytscraper", "internal", "db", "schema.sql");
  let sql = fs.readFileSync(schemaPath, "utf8");
  if (!(await timescaleAvailable(pool))) {
    // eslint-disable-next-line no-console
    console.warn("TimescaleDB is not installed: using plain-Postgres stand-ins (fine for local dev, not for production).");
    await installTimescaleStandIns(pool);
    sql = stripTimescale(sql);
  }
  await pool.query(sql);
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS info
  `);
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS content
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS info.member_news (
      id BIGSERIAL PRIMARY KEY,
      headline TEXT NOT NULL,
      thumbnail_url TEXT NULL,
      date DATE NOT NULL
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS member_news_headline_date_uidx
      ON info.member_news (headline, date)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS member_news_date_desc_idx
      ON info.member_news (date DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS info.member_news_channels (
      news_id BIGINT NOT NULL REFERENCES info.member_news(id) ON DELETE CASCADE,
      youtube_channel_id TEXT NOT NULL REFERENCES yt.youtube_channels(youtube_channel_id) ON DELETE CASCADE,
      PRIMARY KEY (news_id, youtube_channel_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS member_news_channels_channel_idx
      ON info.member_news_channels (youtube_channel_id, news_id DESC)
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS can_manage_assets BOOLEAN NOT NULL DEFAULT false
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS email TEXT NULL,
      ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ NULL
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_users_email_uidx
      ON market.users (lower(email))
      WHERE email IS NOT NULL
  `);
  // Google sign-in is gone (2026-09-29), and so are the Google account IDs it stored (the column's
  // unique index goes with it). Checked first so later runs don't lock the users table for nothing.
  await pool.query(`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'market' AND table_name = 'users' AND column_name = 'google_sub') THEN
        ALTER TABLE market.users DROP COLUMN google_sub;
      END IF;
    END $$
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_email_verification_tokens (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      email TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TIMESTAMPTZ NOT NULL,
      used_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_email_verification_tokens_user_idx
      ON market.user_email_verification_tokens (user_id, created_at DESC)
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS can_create_prediction_markets BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS can_approve_prediction_markets BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS can_resolve_prediction_markets BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS can_void_prediction_markets BOOLEAN NOT NULL DEFAULT false
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS bio TEXT NULL,
      ADD COLUMN IF NOT EXISTS profile_picture_url TEXT NULL,
      ADD COLUMN IF NOT EXISTS profile_color TEXT NULL,
      ADD COLUMN IF NOT EXISTS oshi_coin_asset_id BIGINT NULL REFERENCES market.market_assets(id) ON DELETE SET NULL
  `);
  // A talent's banner art, shown behind the profile header while the player owns her SSR or UR card.
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS profile_banner_asset_id BIGINT NULL REFERENCES market.market_assets(id) ON DELETE SET NULL
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.emojis (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      filename TEXT NOT NULL,
      is_deleted BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_emojis_filename_uidx
      ON market.emojis (filename)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.profile_pictures (
      id BIGSERIAL PRIMARY KEY,
      name TEXT NOT NULL,
      filename_large TEXT NOT NULL,
      filename_small TEXT NOT NULL,
      is_deleted BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_profile_pictures_large_uidx
      ON market.profile_pictures (filename_large)
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_profile_pictures_small_uidx
      ON market.profile_pictures (filename_small)
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS profile_picture_id BIGINT NULL REFERENCES market.profile_pictures(id) ON DELETE SET NULL
  `);
  // A card reaction used as the avatar ("PEK/hype"), unlocked by owning any of that talent's cards.
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS profile_reaction TEXT NULL
  `);
  await pool.query(`
    ALTER TABLE market.users
      DROP CONSTRAINT IF EXISTS users_profile_reaction_check
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD CONSTRAINT users_profile_reaction_check CHECK (profile_reaction IS NULL OR profile_reaction ~ '^[A-Z0-9_]{1,16}/(idle|hype|moon|cope|smug|shock)$')
  `);
  await pool.query(`
    ALTER TABLE market.users
      DROP CONSTRAINT IF EXISTS users_bio_length_check
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD CONSTRAINT users_bio_length_check CHECK (bio IS NULL OR char_length(btrim(bio)) <= 1000)
  `);
  await pool.query(`
    ALTER TABLE market.users
      DROP CONSTRAINT IF EXISTS users_bio_length_check
  `);
  await pool.query(`
    ALTER TABLE market.users
      ADD CONSTRAINT users_bio_length_check CHECK (bio IS NULL OR char_length(btrim(bio)) <= 250)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_friendships (
      id BIGSERIAL PRIMARY KEY,
      requester_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      addressee_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      accepted_at TIMESTAMPTZ NULL,
      CONSTRAINT user_friendships_status_check CHECK (status IN ('pending', 'accepted', 'declined', 'canceled')),
      CONSTRAINT user_friendships_distinct_users_check CHECK (requester_id <> addressee_id)
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS market_user_friendships_pair_uidx
      ON market.user_friendships (
        LEAST(requester_id, addressee_id),
        GREATEST(requester_id, addressee_id)
      )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_friendships_requester_status_idx
      ON market.user_friendships (requester_id, status, created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_friendships_addressee_status_idx
      ON market.user_friendships (addressee_id, status, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_rivals (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      rival_user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, rival_user_id),
      CONSTRAINT user_rivals_distinct_users_check CHECK (user_id <> rival_user_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_rivals_rival_idx
      ON market.user_rivals (rival_user_id, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_networth_history (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      recorded_at TIMESTAMPTZ NOT NULL,
      cash_balance NUMERIC NOT NULL DEFAULT 0,
      total_market_value NUMERIC NOT NULL DEFAULT 0,
      total_equity NUMERIC NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, recorded_at)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_networth_history_user_recorded_desc_idx
      ON market.user_networth_history (user_id, recorded_at DESC)
  `);
  await pool.query(`
    SELECT create_hypertable('market.user_networth_history', 'recorded_at', if_not_exists => TRUE, migrate_data => TRUE)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.achievement_definitions (
      id BIGSERIAL PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      version INTEGER NOT NULL DEFAULT 1,
      category TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      badge_icon TEXT NULL,
      badge_color TEXT NULL,
      reward_cash NUMERIC NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      is_backfill_enabled BOOLEAN NOT NULL DEFAULT true,
      trigger_events TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      rule_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT achievement_definitions_reward_nonnegative_check CHECK (reward_cash >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_achievement_definitions_active_idx
      ON market.achievement_definitions (is_active, key)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_achievements (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      achievement_definition_id BIGINT NOT NULL REFERENCES market.achievement_definitions(id) ON DELETE CASCADE,
      achievement_key TEXT NOT NULL,
      achievement_version INTEGER NOT NULL,
      earned_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      reward_cash NUMERIC NOT NULL DEFAULT 0,
      source_event_type TEXT NOT NULL,
      source_event_id BIGINT NULL,
      evaluation_run_id BIGINT NULL,
      progress_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (user_id, achievement_key, achievement_version),
      CONSTRAINT user_achievements_reward_nonnegative_check CHECK (reward_cash >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_achievements_user_earned_desc_idx
      ON market.user_achievements (user_id, earned_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_trade_streaks (
      user_id BIGINT PRIMARY KEY REFERENCES market.users(id) ON DELETE CASCADE,
      current_streak_days INTEGER NOT NULL DEFAULT 0,
      longest_streak_days INTEGER NOT NULL DEFAULT 0,
      last_trade_day DATE NULL,
      last_trade_fill_id BIGINT NULL,
      streak_started_day DATE NULL,
      longest_streak_started_day DATE NULL,
      longest_streak_ended_day DATE NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT user_trade_streaks_current_nonnegative_check CHECK (current_streak_days >= 0),
      CONSTRAINT user_trade_streaks_longest_nonnegative_check CHECK (longest_streak_days >= 0)
    )
  `);
  // 'new_york' once a row counts New York days (achievements/streaks.js); NULL rows were counted in
  // UTC days and are rebuilt when next read.
  await pool.query(`ALTER TABLE market.user_trade_streaks ADD COLUMN IF NOT EXISTS day_basis TEXT NULL`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.achievement_evaluation_runs (
      id BIGSERIAL PRIMARY KEY,
      run_type TEXT NOT NULL,
      trigger_event_type TEXT NOT NULL,
      trigger_event_id BIGINT NULL,
      target_user_id BIGINT NULL,
      status TEXT NOT NULL DEFAULT 'started',
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ NULL,
      error_text TEXT NULL,
      metadata_json JSONB NOT NULL DEFAULT '{}'::JSONB
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_achievement_evaluation_runs_target_idx
      ON market.achievement_evaluation_runs (target_user_id, started_at DESC)
  `);
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS games
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.game_catalog (
      id BIGSERIAL PRIMARY KEY,
      key TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      game_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      entry_fee_cash NUMERIC NOT NULL DEFAULT 0,
      min_stake_cash NUMERIC NULL,
      max_stake_cash NUMERIC NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      icon_key TEXT NULL,
      banner_key TEXT NULL,
      config_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT games_game_catalog_type_check CHECK (game_type IN ('single_player', 'gacha', 'pvp', 'idle')),
      CONSTRAINT games_game_catalog_status_check CHECK (status IN ('draft', 'active', 'disabled')),
      CONSTRAINT games_game_catalog_entry_fee_nonnegative_check CHECK (entry_fee_cash >= 0),
      CONSTRAINT games_game_catalog_min_stake_nonnegative_check CHECK (min_stake_cash IS NULL OR min_stake_cash >= 0),
      CONSTRAINT games_game_catalog_max_stake_nonnegative_check CHECK (max_stake_cash IS NULL OR max_stake_cash >= 0),
      CONSTRAINT games_game_catalog_stake_order_check CHECK (
        min_stake_cash IS NULL OR max_stake_cash IS NULL OR max_stake_cash >= min_stake_cash
      )
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_game_catalog_status_sort_idx
      ON games.game_catalog (status, sort_order ASC, id ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.game_sessions (
      id BIGSERIAL PRIMARY KEY,
      game_id BIGINT NOT NULL REFERENCES games.game_catalog(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'created',
      entry_fee_cash NUMERIC NOT NULL DEFAULT 0,
      payout_cash NUMERIC NOT NULL DEFAULT 0,
      seed TEXT NULL,
      score NUMERIC NULL,
      result_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT games_game_sessions_status_check CHECK (status IN ('created', 'active', 'completed', 'cancelled', 'refunded')),
      CONSTRAINT games_game_sessions_entry_fee_nonnegative_check CHECK (entry_fee_cash >= 0),
      CONSTRAINT games_game_sessions_payout_nonnegative_check CHECK (payout_cash >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_game_sessions_user_created_idx
      ON games.game_sessions (user_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_game_sessions_game_created_idx
      ON games.game_sessions (game_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_game_sessions_status_created_idx
      ON games.game_sessions (status, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.user_cosmetics (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      cosmetic_key TEXT NOT NULL,
      cosmetic_type TEXT NOT NULL,
      rarity TEXT NOT NULL DEFAULT 'common',
      source_type TEXT NOT NULL,
      source_reference_id BIGINT NULL,
      metadata_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      granted_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_user_cosmetics_user_granted_idx
      ON games.user_cosmetics (user_id, granted_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.user_equipped_cosmetics (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      slot_key TEXT NOT NULL,
      user_cosmetic_id BIGINT NOT NULL REFERENCES games.user_cosmetics(id) ON DELETE CASCADE,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, slot_key)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.gacha_pulls (
      id BIGSERIAL PRIMARY KEY,
      game_id BIGINT NOT NULL REFERENCES games.game_catalog(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      game_session_id BIGINT NULL REFERENCES games.game_sessions(id) ON DELETE SET NULL,
      cost_cash NUMERIC NOT NULL DEFAULT 0,
      rng_seed_hash TEXT NOT NULL,
      reward_type TEXT NOT NULL,
      reward_key TEXT NOT NULL,
      duplicate_compensation_cash NUMERIC NOT NULL DEFAULT 0,
      metadata_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT games_gacha_pulls_cost_nonnegative_check CHECK (cost_cash >= 0),
      CONSTRAINT games_gacha_pulls_duplicate_comp_nonnegative_check CHECK (duplicate_compensation_cash >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_gacha_pulls_user_created_idx
      ON games.gacha_pulls (user_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.gacha_prize_items (
      id BIGSERIAL PRIMARY KEY,
      game_key TEXT NOT NULL DEFAULT 'capsule-gacha',
      cosmetic_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      cosmetic_type TEXT NOT NULL DEFAULT 'profile_badge',
      rarity TEXT NOT NULL DEFAULT 'common',
      slot_key TEXT NULL,
      pull_weight NUMERIC NOT NULL DEFAULT 1,
      image_key TEXT NOT NULL,
      filename TEXT NOT NULL,
      metadata_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      is_active BOOLEAN NOT NULL DEFAULT true,
      is_deleted BOOLEAN NOT NULL DEFAULT false,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT games_gacha_prize_items_pull_weight_nonnegative_check CHECK (pull_weight >= 0),
      CONSTRAINT games_gacha_prize_items_game_image_unique UNIQUE (game_key, image_key),
      CONSTRAINT games_gacha_prize_items_game_cosmetic_unique UNIQUE (game_key, cosmetic_key)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_gacha_prize_items_game_active_idx
      ON games.gacha_prize_items (game_key, is_deleted, is_active, sort_order ASC, id ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.pvp_matches (
      id BIGSERIAL PRIMARY KEY,
      game_id BIGINT NOT NULL REFERENCES games.game_catalog(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'queued',
      stake_cash NUMERIC NOT NULL DEFAULT 0,
      prize_pool_cash NUMERIC NOT NULL DEFAULT 0,
      result_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      started_at TIMESTAMPTZ NULL,
      completed_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT games_pvp_matches_status_check CHECK (status IN ('queued', 'active', 'completed', 'cancelled')),
      CONSTRAINT games_pvp_matches_stake_nonnegative_check CHECK (stake_cash >= 0),
      CONSTRAINT games_pvp_matches_prize_pool_nonnegative_check CHECK (prize_pool_cash >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_pvp_matches_status_created_idx
      ON games.pvp_matches (status, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS games.pvp_match_players (
      id BIGSERIAL PRIMARY KEY,
      match_id BIGINT NOT NULL REFERENCES games.pvp_matches(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'joined',
      outcome TEXT NULL,
      payout_cash NUMERIC NOT NULL DEFAULT 0,
      submitted_at TIMESTAMPTZ NULL,
      joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT games_pvp_match_players_status_check CHECK (status IN ('joined', 'submitted', 'forfeited', 'removed')),
      CONSTRAINT games_pvp_match_players_outcome_check CHECK (outcome IS NULL OR outcome IN ('win', 'loss', 'draw', 'forfeit')),
      CONSTRAINT games_pvp_match_players_payout_nonnegative_check CHECK (payout_cash >= 0),
      CONSTRAINT games_pvp_match_players_match_user_unique UNIQUE (match_id, user_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS games_pvp_match_players_user_joined_idx
      ON games.pvp_match_players (user_id, joined_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_categories (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      description TEXT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_active BOOLEAN NOT NULL DEFAULT true,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT prediction_market_categories_slug_check CHECK (char_length(btrim(slug)) BETWEEN 1 AND 80),
      CONSTRAINT prediction_market_categories_display_name_check CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_categories_active_sort_idx
      ON market.prediction_market_categories (is_active, sort_order ASC, id ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_markets (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      title TEXT NOT NULL,
      subtitle TEXT NULL,
      description TEXT NULL,
      rules_text TEXT NOT NULL,
      resolution_source_text TEXT NOT NULL,
      category_id BIGINT NULL REFERENCES market.prediction_market_categories(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      trading_status TEXT NOT NULL DEFAULT 'pending_open',
      visibility TEXT NOT NULL DEFAULT 'public',
      market_type TEXT NOT NULL DEFAULT 'binary',
      creator_user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE RESTRICT,
      approver_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      resolver_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      resolution_outcome TEXT NULL,
      resolution_notes TEXT NULL,
      featured_image_url TEXT NULL,
      metadata_json JSONB NOT NULL DEFAULT '{}'::JSONB,
      opens_at TIMESTAMPTZ NOT NULL,
      closes_at TIMESTAMPTZ NOT NULL,
      resolves_after TIMESTAMPTZ NULL,
      approved_at TIMESTAMPTZ NULL,
      trading_opened_at TIMESTAMPTZ NULL,
      trading_closed_at TIMESTAMPTZ NULL,
      resolved_at TIMESTAMPTZ NULL,
      voided_at TIMESTAMPTZ NULL,
      last_traded_probability NUMERIC NULL,
      last_trade_at TIMESTAMPTZ NULL,
      total_volume_cash NUMERIC NOT NULL DEFAULT 0,
      open_interest_shares NUMERIC NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT prediction_markets_status_check CHECK (status IN ('draft', 'pending_approval', 'open', 'closed', 'resolving', 'resolved', 'voided', 'rejected')),
      CONSTRAINT prediction_markets_trading_status_check CHECK (trading_status IN ('pending_open', 'open', 'halted', 'closed', 'resolved', 'voided')),
      CONSTRAINT prediction_markets_visibility_check CHECK (visibility IN ('public', 'unlisted', 'private')),
      CONSTRAINT prediction_markets_market_type_check CHECK (market_type IN ('binary')),
      CONSTRAINT prediction_markets_resolution_outcome_check CHECK (resolution_outcome IS NULL OR resolution_outcome IN ('yes', 'no', 'void')),
      CONSTRAINT prediction_markets_slug_check CHECK (char_length(btrim(slug)) BETWEEN 1 AND 120),
      CONSTRAINT prediction_markets_title_check CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
      CONSTRAINT prediction_markets_rules_check CHECK (char_length(btrim(rules_text)) BETWEEN 1 AND 10000),
      CONSTRAINT prediction_markets_resolution_source_check CHECK (char_length(btrim(resolution_source_text)) BETWEEN 1 AND 5000),
      CONSTRAINT prediction_markets_time_order_check CHECK (closes_at > opens_at),
      CONSTRAINT prediction_markets_resolves_after_check CHECK (resolves_after IS NULL OR resolves_after >= closes_at),
      CONSTRAINT prediction_markets_probability_bounds_check CHECK (
        last_traded_probability IS NULL OR (last_traded_probability >= 0.01 AND last_traded_probability <= 0.99)
      )
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_markets_status_opens_idx
      ON market.prediction_markets (status, opens_at ASC, id ASC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_markets_status_closes_idx
      ON market.prediction_markets (status, closes_at ASC, id ASC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_markets_creator_created_idx
      ON market.prediction_markets (creator_user_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_outcomes (
      id BIGSERIAL PRIMARY KEY,
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      outcome_code TEXT NOT NULL,
      label TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      is_winner BOOLEAN NOT NULL DEFAULT false,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT prediction_market_outcomes_code_check CHECK (outcome_code IN ('yes', 'no')),
      CONSTRAINT prediction_market_outcomes_label_check CHECK (char_length(btrim(label)) BETWEEN 1 AND 80),
      UNIQUE (market_id, outcome_code),
      UNIQUE (market_id, sort_order)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_outcomes_market_idx
      ON market.prediction_market_outcomes (market_id, sort_order ASC, id ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_orders (
      id BIGSERIAL PRIMARY KEY,
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      outcome_id BIGINT NOT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      side TEXT NOT NULL,
      order_type TEXT NOT NULL DEFAULT 'limit',
      time_in_force TEXT NOT NULL DEFAULT 'gtc',
      funding_type TEXT NOT NULL DEFAULT 'cash',
      price NUMERIC NOT NULL,
      original_quantity NUMERIC NOT NULL,
      open_quantity NUMERIC NOT NULL,
      matched_quantity NUMERIC NOT NULL DEFAULT 0,
      cash_reserved NUMERIC NOT NULL DEFAULT 0,
      coin_collateral_reserved NUMERIC NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'open',
      cancelled_at TIMESTAMPTZ NULL,
      expires_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT prediction_market_orders_side_check CHECK (side IN ('buy', 'sell')),
      CONSTRAINT prediction_market_orders_type_check CHECK (order_type IN ('limit')),
      CONSTRAINT prediction_market_orders_tif_check CHECK (time_in_force IN ('gtc')),
      CONSTRAINT prediction_market_orders_funding_check CHECK (funding_type IN ('cash', 'cash_and_collateral')),
      CONSTRAINT prediction_market_orders_status_check CHECK (status IN ('open', 'partially_filled', 'filled', 'cancelled', 'rejected', 'expired')),
      CONSTRAINT prediction_market_orders_price_check CHECK (price >= 0.01 AND price <= 0.99),
      CONSTRAINT prediction_market_orders_original_qty_check CHECK (original_quantity > 0),
      CONSTRAINT prediction_market_orders_open_qty_check CHECK (open_quantity >= 0),
      CONSTRAINT prediction_market_orders_matched_qty_check CHECK (matched_quantity >= 0),
      CONSTRAINT prediction_market_orders_cash_reserved_check CHECK (cash_reserved >= 0),
      CONSTRAINT prediction_market_orders_coin_reserved_check CHECK (coin_collateral_reserved >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_orders_book_idx
      ON market.prediction_market_orders (market_id, outcome_id, status, price DESC, created_at ASC, id ASC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_orders_user_idx
      ON market.prediction_market_orders (user_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_trades (
      id BIGSERIAL PRIMARY KEY,
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      outcome_id BIGINT NOT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE CASCADE,
      trade_kind TEXT NOT NULL DEFAULT 'secondary',
      maker_order_id BIGINT NULL REFERENCES market.prediction_market_orders(id) ON DELETE SET NULL,
      taker_order_id BIGINT NULL REFERENCES market.prediction_market_orders(id) ON DELETE SET NULL,
      maker_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      taker_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      maker_outcome_id BIGINT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE SET NULL,
      taker_outcome_id BIGINT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE SET NULL,
      maker_side TEXT NULL,
      taker_side TEXT NULL,
      buy_order_id BIGINT NULL REFERENCES market.prediction_market_orders(id) ON DELETE SET NULL,
      sell_order_id BIGINT NULL REFERENCES market.prediction_market_orders(id) ON DELETE SET NULL,
      buy_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      sell_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      price NUMERIC NOT NULL,
      quantity NUMERIC NOT NULL,
      notional_cash NUMERIC NOT NULL,
      fee_cash_buy NUMERIC NOT NULL DEFAULT 0,
      fee_cash_sell NUMERIC NOT NULL DEFAULT 0,
      matched_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT prediction_market_trades_kind_check CHECK (trade_kind IN ('secondary', 'mint', 'redeem')),
      CONSTRAINT prediction_market_trades_maker_side_check CHECK (maker_side IS NULL OR maker_side IN ('buy', 'sell')),
      CONSTRAINT prediction_market_trades_taker_side_check CHECK (taker_side IS NULL OR taker_side IN ('buy', 'sell')),
      CONSTRAINT prediction_market_trades_price_check CHECK (price >= 0.01 AND price <= 0.99),
      CONSTRAINT prediction_market_trades_quantity_check CHECK (quantity > 0),
      CONSTRAINT prediction_market_trades_notional_check CHECK (notional_cash >= 0),
      CONSTRAINT prediction_market_trades_fee_buy_check CHECK (fee_cash_buy >= 0),
      CONSTRAINT prediction_market_trades_fee_sell_check CHECK (fee_cash_sell >= 0),
      CONSTRAINT prediction_market_trades_user_distinct_check CHECK (
        buy_user_id IS NULL OR sell_user_id IS NULL OR buy_user_id <> sell_user_id
      )
    )
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      ADD COLUMN IF NOT EXISTS trade_kind TEXT NOT NULL DEFAULT 'secondary',
      ADD COLUMN IF NOT EXISTS maker_order_id BIGINT NULL REFERENCES market.prediction_market_orders(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS taker_order_id BIGINT NULL REFERENCES market.prediction_market_orders(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS maker_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS taker_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      ADD COLUMN IF NOT EXISTS maker_outcome_id BIGINT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS taker_outcome_id BIGINT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS maker_side TEXT NULL,
      ADD COLUMN IF NOT EXISTS taker_side TEXT NULL
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      ALTER COLUMN buy_user_id DROP NOT NULL,
      ALTER COLUMN sell_user_id DROP NOT NULL
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      DROP CONSTRAINT IF EXISTS prediction_market_trades_kind_check
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      ADD CONSTRAINT prediction_market_trades_kind_check CHECK (trade_kind IN ('secondary', 'mint', 'redeem', 'amm'))
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      DROP CONSTRAINT IF EXISTS prediction_market_trades_maker_side_check
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      ADD CONSTRAINT prediction_market_trades_maker_side_check CHECK (maker_side IS NULL OR maker_side IN ('buy', 'sell'))
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      DROP CONSTRAINT IF EXISTS prediction_market_trades_taker_side_check
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      ADD CONSTRAINT prediction_market_trades_taker_side_check CHECK (taker_side IS NULL OR taker_side IN ('buy', 'sell'))
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      DROP CONSTRAINT IF EXISTS prediction_market_trades_user_distinct_check
  `);
  await pool.query(`
    ALTER TABLE market.prediction_market_trades
      ADD CONSTRAINT prediction_market_trades_user_distinct_check CHECK (
        buy_user_id IS NULL OR sell_user_id IS NULL OR buy_user_id <> sell_user_id
      )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_trades_market_matched_idx
      ON market.prediction_market_trades (market_id, matched_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_trades_user_matched_idx
      ON market.prediction_market_trades (buy_user_id, matched_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_trades_counterparty_matched_idx
      ON market.prediction_market_trades (sell_user_id, matched_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_positions (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      outcome_id BIGINT NOT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE CASCADE,
      shares NUMERIC NOT NULL DEFAULT 0,
      avg_entry_price NUMERIC NOT NULL DEFAULT 0,
      realized_pnl_cash NUMERIC NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, market_id, outcome_id),
      CONSTRAINT prediction_market_positions_shares_check CHECK (shares >= 0),
      CONSTRAINT prediction_market_positions_avg_entry_check CHECK (avg_entry_price >= 0 AND avg_entry_price <= 0.99),
      CONSTRAINT prediction_market_positions_realized_pnl_check CHECK (realized_pnl_cash = realized_pnl_cash)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_positions_market_idx
      ON market.prediction_market_positions (market_id, outcome_id, shares DESC, user_id ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_price_history (
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      outcome_id BIGINT NOT NULL REFERENCES market.prediction_market_outcomes(id) ON DELETE CASCADE,
      bucket_interval TEXT NOT NULL,
      bucket_ts TIMESTAMPTZ NOT NULL,
      open NUMERIC NULL,
      high NUMERIC NULL,
      low NUMERIC NULL,
      close NUMERIC NULL,
      last NUMERIC NULL,
      volume_shares NUMERIC NOT NULL DEFAULT 0,
      volume_cash NUMERIC NOT NULL DEFAULT 0,
      trade_count INTEGER NOT NULL DEFAULT 0,
      best_bid NUMERIC NULL,
      best_ask NUMERIC NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (market_id, outcome_id, bucket_interval, bucket_ts),
      CONSTRAINT prediction_market_price_history_interval_check CHECK (bucket_interval IN ('1m', '5m', '1h', '1d')),
      CONSTRAINT prediction_market_price_history_trade_count_check CHECK (trade_count >= 0),
      CONSTRAINT prediction_market_price_history_volume_shares_check CHECK (volume_shares >= 0),
      CONSTRAINT prediction_market_price_history_volume_cash_check CHECK (volume_cash >= 0)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_price_history_lookup_idx
      ON market.prediction_market_price_history (market_id, outcome_id, bucket_interval, bucket_ts DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.prediction_market_events (
      id BIGSERIAL PRIMARY KEY,
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      actor_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      event_type TEXT NOT NULL,
      event_data JSONB NOT NULL DEFAULT '{}'::JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT prediction_market_events_type_check CHECK (
        event_type IN (
          'market_created',
          'market_updated',
          'submitted_for_approval',
          'market_approved',
          'market_rejected',
          'market_opened',
          'market_closed',
          'resolution_proposed',
          'market_resolved',
          'market_voided',
          'order_placed',
          'order_cancelled',
          'trade_matched'
        )
      )
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS prediction_market_events_market_created_idx
      ON market.prediction_market_events (market_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.prediction_market_comments (
      id BIGSERIAL PRIMARY KEY,
      market_id BIGINT NOT NULL REFERENCES market.prediction_markets(id) ON DELETE CASCADE,
      author_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT content_prediction_market_comments_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_prediction_market_comments_market_idx
      ON content.prediction_market_comments (market_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_prediction_market_comments_author_idx
      ON content.prediction_market_comments (author_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_leaderboard_current (
      user_id BIGINT PRIMARY KEY REFERENCES market.users(id) ON DELETE CASCADE,
      username_snapshot TEXT NOT NULL,
      profile_picture_url TEXT NULL,
      profile_color TEXT NULL,
      cash_balance NUMERIC NOT NULL DEFAULT 0,
      holdings_market_value NUMERIC NOT NULL DEFAULT 0,
      total_unrealized_pnl NUMERIC NOT NULL DEFAULT 0,
      total_equity NUMERIC NOT NULL DEFAULT 0,
      daily_change_abs NUMERIC NOT NULL DEFAULT 0,
      daily_change_pct NUMERIC NULL,
      weekly_change_abs NUMERIC NOT NULL DEFAULT 0,
      weekly_change_pct NUMERIC NULL,
      largest_position_asset_id BIGINT NULL REFERENCES market.market_assets(id) ON DELETE SET NULL,
      largest_position_symbol TEXT NULL,
      largest_position_value NUMERIC NULL,
      best_asset_id BIGINT NULL REFERENCES market.market_assets(id) ON DELETE SET NULL,
      best_asset_symbol TEXT NULL,
      best_asset_unrealized_pnl NUMERIC NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // The ranking's own order (netWorth.js, predictionMarketDb.js). It replaced
  // market_user_leaderboard_current_equity_idx (total_equity DESC, user_id), dropped further down.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_leaderboard_current_rank_idx
      ON market.user_leaderboard_current (total_equity DESC, username_snapshot ASC, user_id ASC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_leaderboard_current_daily_change_idx
      ON market.user_leaderboard_current (daily_change_pct DESC NULLS LAST, user_id ASC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_leaderboard_current_updated_idx
      ON market.user_leaderboard_current (updated_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_oshiboard_current (
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      username_snapshot TEXT NOT NULL,
      profile_picture_url TEXT NULL,
      profile_color TEXT NULL,
      coin_quantity NUMERIC NOT NULL DEFAULT 0,
      coin_market_value NUMERIC NOT NULL DEFAULT 0,
      total_equity NUMERIC NOT NULL DEFAULT 0,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (asset_id, user_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_oshiboard_current_asset_quantity_idx
      ON market.user_oshiboard_current (asset_id, coin_quantity DESC, user_id ASC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_oshiboard_current_user_idx
      ON market.user_oshiboard_current (user_id, coin_quantity DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_user_oshiboard_current_updated_idx
      ON market.user_oshiboard_current (updated_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.articles (
      id BIGSERIAL PRIMARY KEY,
      slug TEXT NOT NULL UNIQUE,
      news_id BIGINT NULL UNIQUE REFERENCES info.member_news(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      subtitle TEXT NULL,
      tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      thumbnail_url TEXT NULL,
      content TEXT NOT NULL DEFAULT '',
      author_id BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      likes INTEGER NOT NULL DEFAULT 0,
      saves INTEGER NOT NULL DEFAULT 0,
      views INTEGER NOT NULL DEFAULT 0,
      is_news BOOLEAN NOT NULL DEFAULT false,
      status TEXT NOT NULL DEFAULT 'published',
      published_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT content_articles_status_check CHECK (status IN ('draft', 'published'))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_articles_published_idx
      ON content.articles (status, published_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_articles_author_idx
      ON content.articles (author_id, created_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_articles_is_news_idx
      ON content.articles (is_news, published_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_articles_status_is_news_published_idx
      ON content.articles (status, is_news, published_at DESC, id DESC)
  `);
  await pool.query(`
    ALTER TABLE content.articles
      ADD COLUMN IF NOT EXISTS views INTEGER NOT NULL DEFAULT 0
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.article_assets (
      article_id BIGINT NOT NULL REFERENCES content.articles(id) ON DELETE CASCADE,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      PRIMARY KEY (article_id, asset_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_article_assets_asset_idx
      ON content.article_assets (asset_id, article_id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.article_comments (
      id BIGSERIAL PRIMARY KEY,
      article_id BIGINT NOT NULL REFERENCES content.articles(id) ON DELETE CASCADE,
      author_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      mood TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT content_article_comments_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
      CONSTRAINT content_article_comments_mood_check CHECK (
        mood IS NULL
        OR mood IN (
          'Bullish',
          'Bearish',
          'Neutral',
          'Hodling',
          'Dump Eet',
          'He Bought?',
          'He Sold?',
          'Diamond Hands',
          'Watching',
          'Accumulating'
        )
      )
    )
  `);
  await pool.query(`
    ALTER TABLE content.article_comments
    ADD COLUMN IF NOT EXISTS mood TEXT
  `);
  await pool.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'content_article_comments_mood_check'
      ) THEN
        ALTER TABLE content.article_comments
        ADD CONSTRAINT content_article_comments_mood_check CHECK (
          mood IS NULL
          OR mood IN (
            'Bullish',
            'Bearish',
            'Neutral',
            'Hodling',
            'Dump Eet',
            'He Bought?',
            'He Sold?',
            'Diamond Hands',
            'Watching',
            'Accumulating'
          )
        );
      END IF;
    END
    $$;
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_article_comments_article_idx
      ON content.article_comments (article_id, created_at ASC, id ASC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.asset_comments (
      id BIGSERIAL PRIMARY KEY,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      author_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      mood TEXT,
      upvotes INTEGER NOT NULL DEFAULT 0,
      downvotes INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT content_asset_comments_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
      CONSTRAINT content_asset_comments_vote_counts_check CHECK (upvotes >= 0 AND downvotes >= 0),
      CONSTRAINT content_asset_comments_mood_check CHECK (
        mood IS NULL
        OR mood IN (
          'Bullish',
          'Bearish',
          'Neutral',
          'Hodling',
          'Dump Eet',
          'He Bought?',
          'He Sold?',
          'Diamond Hands',
          'Watching',
          'Accumulating'
        )
      )
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_asset_comments_asset_idx
      ON content.asset_comments (asset_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_asset_comments_author_idx
      ON content.asset_comments (author_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.asset_comment_votes (
      comment_id BIGINT NOT NULL REFERENCES content.asset_comments(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      value SMALLINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (comment_id, user_id),
      CONSTRAINT content_asset_comment_votes_value_check CHECK (value IN (-1, 1))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_asset_comment_votes_user_idx
      ON content.asset_comment_votes (user_id, updated_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.article_likes (
      article_id BIGINT NOT NULL REFERENCES content.articles(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (article_id, user_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_article_likes_user_idx
      ON content.article_likes (user_id, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.article_saves (
      article_id BIGINT NOT NULL REFERENCES content.articles(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (article_id, user_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_article_saves_user_idx
      ON content.article_saves (user_id, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.news_article_proposals (
      id BIGSERIAL PRIMARY KEY,
      article_id BIGINT NOT NULL REFERENCES content.articles(id) ON DELETE CASCADE,
      author_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      title TEXT NULL,
      subtitle TEXT NULL,
      tags TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      thumbnail_url TEXT NULL,
      content TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT content_news_article_proposals_status_check CHECK (status IN ('pending', 'approved', 'rejected')),
      CONSTRAINT content_news_article_proposals_content_check CHECK (char_length(btrim(content)) BETWEEN 1 AND 20000)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_news_article_proposals_article_idx
      ON content.news_article_proposals (article_id, created_at DESC, id DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.news_article_proposal_votes (
      proposal_id BIGINT NOT NULL REFERENCES content.news_article_proposals(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      value SMALLINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (proposal_id, user_id),
      CONSTRAINT content_news_article_proposal_votes_value_check CHECK (value IN (-1, 1))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_news_article_proposal_votes_user_idx
      ON content.news_article_proposal_votes (user_id, updated_at DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_news_article_proposal_votes_proposal_idx
      ON content.news_article_proposal_votes (proposal_id, updated_at DESC)
  `);
  await pool.query(`
    CREATE SCHEMA IF NOT EXISTS chat
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.channels (
      id BIGSERIAL PRIMARY KEY,
      scope_type TEXT NOT NULL,
      scope_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      description TEXT NULL,
      posting_policy TEXT NOT NULL DEFAULT 'authenticated',
      is_active BOOLEAN NOT NULL DEFAULT true,
      metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chat_channels_scope_type_check CHECK (scope_type IN ('asset', 'unit', 'market', 'meta')),
      CONSTRAINT chat_channels_posting_policy_check CHECK (posting_policy IN ('authenticated', 'admins_only', 'read_only'))
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS chat_channels_scope_uidx
      ON chat.channels (scope_type, scope_key)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_channels_scope_type_idx
      ON chat.channels (scope_type, is_active, display_name)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.messages (
      id BIGSERIAL PRIMARY KEY,
      channel_id BIGINT NOT NULL REFERENCES chat.channels(id) ON DELETE CASCADE,
      author_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      reply_to_message_id BIGINT NULL REFERENCES chat.messages(id) ON DELETE SET NULL,
      edited_at TIMESTAMPTZ NULL,
      moderated_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      moderated_reason TEXT NULL,
      moderated_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chat_messages_status_check CHECK (status IN ('active', 'deleted', 'moderated')),
      CONSTRAINT chat_messages_body_check CHECK (char_length(btrim(body)) BETWEEN 1 AND 1000)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_messages_channel_message_idx
      ON chat.messages (channel_id, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_messages_author_created_idx
      ON chat.messages (author_id, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.user_channel_state (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      channel_id BIGINT NOT NULL REFERENCES chat.channels(id) ON DELETE CASCADE,
      last_read_message_id BIGINT NULL REFERENCES chat.messages(id) ON DELETE SET NULL,
      followed BOOLEAN NOT NULL DEFAULT true,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, channel_id)
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_user_channel_state_channel_idx
      ON chat.user_channel_state (channel_id, updated_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.user_moderation_actions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      channel_id BIGINT NULL REFERENCES chat.channels(id) ON DELETE CASCADE,
      action_type TEXT NOT NULL,
      reason TEXT NULL,
      created_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      expires_at TIMESTAMPTZ NULL,
      revoked_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chat_user_moderation_action_type_check CHECK (action_type IN ('mute', 'ban'))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_user_moderation_actions_active_idx
      ON chat.user_moderation_actions (user_id, channel_id, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.message_reports (
      id BIGSERIAL PRIMARY KEY,
      message_id BIGINT NOT NULL REFERENCES chat.messages(id) ON DELETE CASCADE,
      reporter_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      reason TEXT NOT NULL,
      details TEXT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      reviewed_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      reviewed_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chat_message_reports_status_check CHECK (status IN ('open', 'resolved', 'dismissed'))
    )
  `);
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS chat_message_reports_message_reporter_uidx
      ON chat.message_reports (message_id, reporter_id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_message_reports_status_idx
      ON chat.message_reports (status, created_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.archived_messages (
      id BIGINT PRIMARY KEY,
      channel_id BIGINT NOT NULL REFERENCES chat.channels(id) ON DELETE CASCADE,
      author_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      status TEXT NOT NULL,
      reply_to_message_id BIGINT NULL,
      edited_at TIMESTAMPTZ NULL,
      moderated_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      moderated_reason TEXT NULL,
      moderated_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL,
      archived_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT chat_archived_messages_status_check CHECK (status IN ('active', 'deleted', 'moderated'))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_archived_messages_channel_message_idx
      ON chat.archived_messages (channel_id, id DESC)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS chat_archived_messages_channel_created_idx
      ON chat.archived_messages (channel_id, created_at DESC)
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      ADD COLUMN IF NOT EXISTS current_persistent_offset NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS current_transient_offset NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS offsets_updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  `);
  await pool.query(`
    ALTER TABLE market.asset_daily_market_state
      ADD COLUMN IF NOT EXISTS mid_close_mark NUMERIC NULL
  `);
  await pool.query(`
    ALTER TABLE market.channel_daily_snapshots
      ALTER COLUMN video_count DROP NOT NULL
  `);
  await pool.query(`
    ALTER TABLE market.market_settlement_runs
      ADD COLUMN IF NOT EXISTS source_market_date DATE NULL
  `);
  await pool.query(`
    UPDATE market.market_settlement_runs
    SET source_market_date = market_date
    WHERE source_market_date IS NULL
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      ADD COLUMN IF NOT EXISTS adjustment_min_pct NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS adjustment_max_pct NUMERIC NOT NULL DEFAULT 200,
      ADD COLUMN IF NOT EXISTS adjustment_enabled BOOLEAN NOT NULL DEFAULT true,
      ADD COLUMN IF NOT EXISTS supply_evaluation_cadence TEXT NOT NULL DEFAULT 'weekly',
      ADD COLUMN IF NOT EXISTS broker_buffer_pct NUMERIC NOT NULL DEFAULT 0.02
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      DROP CONSTRAINT IF EXISTS market_assets_adjustment_pct_check
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      ADD CONSTRAINT market_assets_adjustment_pct_check CHECK (
        adjustment_min_pct >= 0 AND adjustment_max_pct >= adjustment_min_pct
      )
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      DROP CONSTRAINT IF EXISTS market_assets_supply_evaluation_cadence_check
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      ADD CONSTRAINT market_assets_supply_evaluation_cadence_check CHECK (
        supply_evaluation_cadence IN ('weekly', 'monthly', 'quarterly', 'manual')
      )
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      DROP CONSTRAINT IF EXISTS market_assets_broker_buffer_pct_check
  `);
  await pool.query(`
    ALTER TABLE market.market_assets
      ADD CONSTRAINT market_assets_broker_buffer_pct_check CHECK (
        broker_buffer_pct >= 0 AND broker_buffer_pct < 1
      )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.adjustment_sessions (
      id BIGSERIAL PRIMARY KEY,
      market_date DATE NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'scheduled',
      generated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      opened_at TIMESTAMPTZ NULL,
      completed_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT adjustment_sessions_status_check CHECK (status IN ('scheduled', 'active', 'completed', 'cancelled'))
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.asset_adjustment_intervals (
      id BIGSERIAL PRIMARY KEY,
      session_id BIGINT NOT NULL REFERENCES market.adjustment_sessions(id) ON DELETE CASCADE,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      interval_key TEXT NOT NULL,
      scheduled_at TIMESTAMPTZ NOT NULL,
      strength_pct NUMERIC NOT NULL,
      base_rate NUMERIC NOT NULL,
      price_before NUMERIC NULL,
      price_after NUMERIC NULL,
      status TEXT NOT NULL DEFAULT 'scheduled',
      applied_at TIMESTAMPTZ NULL,
      metadata_json JSONB NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      UNIQUE (session_id, asset_id, interval_key),
      CONSTRAINT asset_adjustment_intervals_interval_key_check CHECK (interval_key IN ('open', 'lunch', 'late', 'overnight')),
      CONSTRAINT asset_adjustment_intervals_strength_check CHECK (strength_pct >= 0),
      CONSTRAINT asset_adjustment_intervals_base_rate_check CHECK (base_rate > 0),
      CONSTRAINT asset_adjustment_intervals_status_check CHECK (status IN ('scheduled', 'applied', 'skipped', 'cancelled'))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_asset_adjustment_intervals_due_idx
      ON market.asset_adjustment_intervals (status, scheduled_at, id)
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_asset_adjustment_intervals_asset_scheduled_idx
      ON market.asset_adjustment_intervals (asset_id, scheduled_at DESC)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.live_order_batches (
      id BIGSERIAL PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'started',
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ NULL,
      orders_attempted INTEGER NOT NULL DEFAULT 0,
      orders_filled INTEGER NOT NULL DEFAULT 0,
      orders_rejected INTEGER NOT NULL DEFAULT 0,
      error_text TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT live_order_batches_status_check CHECK (status IN ('started', 'completed', 'failed'))
    )
  `);
  await pool.query(`
    ALTER TABLE market.trade_orders
      ADD COLUMN IF NOT EXISTS execute_after TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS live_order_batch_id BIGINT NULL REFERENCES market.live_order_batches(id) ON DELETE SET NULL,
      ADD COLUMN IF NOT EXISTS submitted_market_date DATE NULL,
      ADD COLUMN IF NOT EXISTS submitted_interval_key TEXT NULL
  `);
  // A queued buy holds its estimated cost out of spendable cash until the batch fills, rejects or
  // the player cancels it (trade_orders.held_cash records what each order holds; the cash row keeps
  // the total so net worth can count it).
  await pool.query(`
    ALTER TABLE market.trade_orders
      ADD COLUMN IF NOT EXISTS held_cash NUMERIC NOT NULL DEFAULT 0
  `);
  await pool.query(`
    ALTER TABLE market.portfolio_cash_balances
      ADD COLUMN IF NOT EXISTS held_cash NUMERIC NOT NULL DEFAULT 0
  `);
  // Credit, the second currency (services/economy.js): its balance, and its side of each ledger row.
  await pool.query(`
    ALTER TABLE market.portfolio_cash_balances
      ADD COLUMN IF NOT EXISTS credit_balance NUMERIC NOT NULL DEFAULT 0
  `);
  await pool.query(`
    ALTER TABLE market.ledger_entries
      ADD COLUMN IF NOT EXISTS credit_delta NUMERIC NOT NULL DEFAULT 0
  `);
  // Refunds look up what a player's Cash put into the thing being refunded (economy.refund).
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_ledger_entries_user_reference_idx
      ON market.ledger_entries (user_id, reference_type, reference_id)
  `);
  await pool.query(`
    ALTER TABLE market.trade_orders
      DROP CONSTRAINT IF EXISTS trade_orders_type_check
  `);
  await pool.query(`
    ALTER TABLE market.trade_orders
      ADD CONSTRAINT trade_orders_type_check CHECK (order_type IN ('market', 'live_market'))
  `);
  await pool.query(`
    ALTER TABLE market.trade_orders
      DROP CONSTRAINT IF EXISTS trade_orders_submitted_interval_key_check
  `);
  await pool.query(`
    ALTER TABLE market.trade_orders
      ADD CONSTRAINT trade_orders_submitted_interval_key_check CHECK (
        submitted_interval_key IS NULL OR submitted_interval_key IN ('open', 'lunch', 'late', 'overnight')
      )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_trade_orders_live_due_idx
      ON market.trade_orders (status, execute_after, id)
      WHERE order_type = 'live_market'
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_trade_orders_live_user_interval_idx
      ON market.trade_orders (user_id, submitted_market_date, submitted_interval_key, requested_at DESC)
      WHERE order_type = 'live_market'
  `);
  // The /market order-flow charts window live orders by when they were placed (last hour) and by
  // their batch (last 24h); without these they scan every live order ever placed.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_trade_orders_live_requested_idx
      ON market.trade_orders (requested_at)
      WHERE order_type = 'live_market'
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_trade_orders_live_execute_after_idx
      ON market.trade_orders (execute_after)
      WHERE order_type = 'live_market'
  `);

  // Article comment votes: add upvotes/downvotes counters and vote tracking table
  await pool.query(`
    ALTER TABLE content.article_comments
      ADD COLUMN IF NOT EXISTS upvotes INTEGER NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS downvotes INTEGER NOT NULL DEFAULT 0
  `);
  await pool.query(`
    ALTER TABLE content.article_comments
      DROP CONSTRAINT IF EXISTS content_article_comments_vote_counts_check
  `);
  await pool.query(`
    ALTER TABLE content.article_comments
      ADD CONSTRAINT content_article_comments_vote_counts_check CHECK (upvotes >= 0 AND downvotes >= 0)
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.article_comment_votes (
      comment_id BIGINT NOT NULL REFERENCES content.article_comments(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      value SMALLINT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (comment_id, user_id),
      CONSTRAINT content_article_comment_votes_value_check CHECK (value IN (-1, 1))
    )
  `);
  await pool.query(`
    CREATE INDEX IF NOT EXISTS content_article_comment_votes_user_idx
      ON content.article_comment_votes (user_id, updated_at DESC)
  `);
  await pool.query(`
    ALTER TABLE games.game_catalog DROP CONSTRAINT IF EXISTS games_game_catalog_type_check
  `);
  await pool.query(`
    ALTER TABLE games.game_catalog
      ADD CONSTRAINT games_game_catalog_type_check CHECK (game_type IN ('single_player', 'gacha', 'pvp', 'idle', 'table'))
  `);
  // The Wire: short, automatic headlines built from facts the site already has (stream events
  // from titles, subscriber milestones, viewer records, superchats, the market and the card
  // exchange). See api/src/services/wire.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.wire_items (
      id BIGSERIAL PRIMARY KEY,
      kind TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      headline TEXT NOT NULL,
      blurb TEXT NULL,
      symbols TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
      image_url TEXT NULL,
      link_url TEXT NULL,
      importance SMALLINT NOT NULL DEFAULT 1,
      occurred_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      meta JSONB NOT NULL DEFAULT '{}'::jsonb,
      hidden BOOLEAN NOT NULL DEFAULT false
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS content_wire_items_recent_idx ON content.wire_items (occurred_at DESC) WHERE NOT hidden`);
  // What each stream title was judged to be (so a title is classified once).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.wire_stream_labels (
      video_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      event TEXT NOT NULL,
      confidence NUMERIC NULL,
      classifier TEXT NOT NULL,
      probabilities JSONB NULL,
      labeled_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // /vt/ chatter index: which talent each hololive post mentions and what about. No post text.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.vt_threads (
      thread_no BIGINT PRIMARY KEY,
      subject TEXT NULL,
      symbol TEXT NULL,
      last_modified BIGINT NOT NULL DEFAULT 0,
      last_post_no BIGINT NOT NULL DEFAULT 0,
      fetched_http_date TEXT NULL,
      checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.vt_mentions (
      post_no BIGINT NOT NULL,
      symbol TEXT NOT NULL,
      thread_no BIGINT NOT NULL,
      posted_at TIMESTAMPTZ NOT NULL,
      via TEXT NOT NULL,
      topic TEXT NULL,
      confidence NUMERIC NULL,
      classifier TEXT NOT NULL,
      PRIMARY KEY (post_no, symbol)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS content_vt_mentions_time_idx ON content.vt_mentions (posted_at)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS content_vt_mentions_symbol_time_idx ON content.vt_mentions (symbol, posted_at)`);
  // How many times Jev was asked about a mention; ones it hasn't read yet get re-read up to twice.
  await pool.query(`ALTER TABLE content.vt_mentions ADD COLUMN IF NOT EXISTS attempts SMALLINT NOT NULL DEFAULT 0`);
  // Article auto-tagging: which articles and news items have been judged, and what was added.
  await pool.query(`
    ALTER TABLE content.article_assets
      ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'author'
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.autotag_log (
      kind TEXT NOT NULL,
      ref_id BIGINT NOT NULL,
      symbols TEXT[] NOT NULL DEFAULT '{}',
      classifier TEXT NOT NULL,
      judged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (kind, ref_id)
    )
  `);
  // Stream events in fair value: the day's event lift and what caused it.
  await pool.query(`
    ALTER TABLE market.channel_daily_snapshots
      ADD COLUMN IF NOT EXISTS event_signal NUMERIC NULL,
      ADD COLUMN IF NOT EXISTS event_kinds TEXT[] NULL
  `);
  // The bell: one row per thing a player should hear about (friend requests, mentions, exchange
  // alerts, payouts). Text is written at insert time; `data` keeps the details.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.notifications (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      href TEXT NULL,
      actor_user_id BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      data JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      read_at TIMESTAMPTZ NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_notifications_user_time_idx ON market.notifications (user_id, created_at DESC, id DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_notifications_unread_idx ON market.notifications (user_id) WHERE read_at IS NULL`);
  // How each tagged talent reacts to a HoloNews headline (services/newsMoods.js).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.news_moods (
      news_id BIGINT NOT NULL REFERENCES info.member_news(id) ON DELETE CASCADE,
      symbol TEXT NOT NULL,
      mood TEXT NOT NULL,
      confidence NUMERIC NULL,
      classifier TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 1,
      judged_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (news_id, symbol),
      CONSTRAINT news_moods_mood_check CHECK (mood IN ('idle', 'hype', 'moon', 'cope', 'smug', 'shock'))
    )
  `);
  // ── The core market (docs/market/core-market.md) ─────────────────────────
  // Weekly share fees can put a player in the red; a buyback stock can have more shares held than
  // its (new, lower) max until the buyback closes.
  await pool.query(`ALTER TABLE market.portfolio_cash_balances DROP CONSTRAINT IF EXISTS portfolio_cash_balances_nonnegative_check`);
  await pool.query(`ALTER TABLE market.market_assets DROP CONSTRAINT IF EXISTS market_assets_supply_bounds_check`);
  await pool.query(`ALTER TABLE market.market_assets ADD COLUMN IF NOT EXISTS trading_state TEXT NOT NULL DEFAULT 'open'`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.weekly_evaluations (
      id BIGSERIAL PRIMARY KEY,
      eval_date DATE NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'started',
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      completed_at TIMESTAMPTZ NULL,
      report_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      error_text TEXT NULL
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.weekly_asset_evaluations (
      evaluation_id BIGINT NOT NULL REFERENCES market.weekly_evaluations(id) ON DELETE CASCADE,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      value_now NUMERIC NULL,
      value_before NUMERIC NULL,
      shift NUMERIC NULL,
      z_score NUMERIC NULL,
      dividend_rate NUMERIC NOT NULL DEFAULT 0,
      value_basis NUMERIC NULL,
      per_share NUMERIC NOT NULL DEFAULT 0,
      held NUMERIC NOT NULL DEFAULT 0,
      subscribers BIGINT NULL,
      max_supply_before NUMERIC NULL,
      max_supply_after NUMERIC NULL,
      buyback_action TEXT NULL,
      PRIMARY KEY (evaluation_id, asset_id)
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.dividend_payouts (
      evaluation_id BIGINT NOT NULL REFERENCES market.weekly_evaluations(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      quantity NUMERIC NOT NULL,
      per_share NUMERIC NOT NULL,
      amount NUMERIC NOT NULL,
      PRIMARY KEY (evaluation_id, user_id, asset_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_dividend_payouts_user_idx ON market.dividend_payouts (user_id, evaluation_id DESC)`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.asset_buybacks (
      id BIGSERIAL PRIMARY KEY,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      started_evaluation_id BIGINT NULL REFERENCES market.weekly_evaluations(id) ON DELETE SET NULL,
      closed_evaluation_id BIGINT NULL REFERENCES market.weekly_evaluations(id) ON DELETE SET NULL,
      status TEXT NOT NULL DEFAULT 'active',
      started_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ended_at TIMESTAMPTZ NULL,
      frozen_price NUMERIC NOT NULL,
      target_max_supply NUMERIC NOT NULL,
      held_at_start NUMERIC NOT NULL,
      shares_bought NUMERIC NOT NULL DEFAULT 0,
      cash_paid NUMERIC NOT NULL DEFAULT 0,
      forced_shares NUMERIC NOT NULL DEFAULT 0,
      forced_price NUMERIC NULL,
      CONSTRAINT asset_buybacks_status_check CHECK (status IN ('active', 'met', 'forced'))
    )
  `);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS market_asset_buybacks_one_active_idx ON market.asset_buybacks (asset_id) WHERE status = 'active'`);
  // The offer pays only on shares held before the last tick ahead of the buyback (offer_cutoff_at).
  // A row is a holder who added shares between that tick and the start (late_shares, from the
  // ledger); those sell at the frozen price. Buys are refused while frozen, so a holding only shrinks:
  // the shares still at the offer are always the holding less late_shares. No row: all of them.
  await pool.query(`ALTER TABLE market.asset_buybacks ADD COLUMN IF NOT EXISTS offer_cutoff_at TIMESTAMPTZ NULL`);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.asset_buyback_late_shares (
      buyback_id BIGINT NOT NULL REFERENCES market.asset_buybacks(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL,
      late_shares NUMERIC NOT NULL,
      PRIMARY KEY (buyback_id, user_id),
      CONSTRAINT asset_buyback_late_shares_positive_check CHECK (late_shares > 0)
    )
  `);
  // Shares held are the circulating supply; the broker holds the rest. The old daily print is gone.
  // One time only (stocks still carrying the old base_emission): circulating is recomputed from the
  // holdings with the holdings table locked against fills, and max shares are raised only where
  // players already hold more than the max (to the next 100), so nothing starts over its max.
  const { rows: needsRebase } = await pool.query(`SELECT 1 FROM market.market_assets WHERE base_emission <> 0 LIMIT 1`);
  if (needsRebase.length) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("LOCK TABLE market.portfolio_holdings IN SHARE MODE");
      await client.query(`
        WITH held AS (
          SELECT a.id, COALESCE(SUM(h.quantity), 0) AS held
          FROM market.market_assets a
          LEFT JOIN market.portfolio_holdings h ON h.asset_id = a.id
          GROUP BY a.id
        )
        UPDATE market.market_assets a
        SET max_supply = GREATEST(a.max_supply, CEIL(held.held / 100) * 100),
            circulating_supply = held.held,
            treasury_supply = GREATEST(GREATEST(a.max_supply, CEIL(held.held / 100) * 100) - held.held, 0),
            base_emission = 0,
            current_daily_emission = 0,
            updated_at = now()
        FROM held
        WHERE held.id = a.id
      `);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }
  await pool.query(require("./services/rebuildJobs").schema);
  await pool.query(require("./services/siteState").schema);
  await pool.query(require("./services/bugReports").schema);
  await pool.query(require("./services/marketSecrecy").schema);
  await pool.query(require("./services/ipo").schema);
  await pool.query(require("./services/auth").passwordResetSchema);
  await applyGamesSchema(pool);
  await applyMahjongSchema(pool);
  await applyPredictionsSchema(pool);

  // Moderation (services/moderation.js). Site-wide suspension: a player with suspended_at set and
  // suspended_until NULL (permanent) or still ahead can sign in and look around but not write.
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS suspended_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS suspended_until TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS suspension_reason TEXT NULL,
      ADD COLUMN IF NOT EXISTS suspended_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_users_suspended_idx ON market.users (id) WHERE suspended_at IS NOT NULL`);
  // Hidden comments: gone for everyone but admins, who see them marked and can bring them back.
  for (const table of ["content.asset_comments", "content.article_comments", "content.prediction_market_comments"]) {
    await pool.query(`
      ALTER TABLE ${table}
        ADD COLUMN IF NOT EXISTS hidden_at TIMESTAMPTZ NULL,
        ADD COLUMN IF NOT EXISTS hidden_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
        ADD COLUMN IF NOT EXISTS hidden_reason TEXT NULL
    `);
  }
  // The announcement banner every page shows under the header (services/siteState.js).
  await pool.query(`
    ALTER TABLE market.site_state
      ADD COLUMN IF NOT EXISTS announcement_text TEXT NULL,
      ADD COLUMN IF NOT EXISTS announcement_tone TEXT NULL,
      ADD COLUMN IF NOT EXISTS announcement_link TEXT NULL,
      ADD COLUMN IF NOT EXISTS announcement_expires_at TIMESTAMPTZ NULL,
      ADD COLUMN IF NOT EXISTS announcement_posted_at TIMESTAMPTZ NULL
  `);
  // Every admin action from the moderation tools, newest first on /admin/moderation.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.admin_actions (
      id BIGSERIAL PRIMARY KEY,
      actor_id BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      action TEXT NOT NULL,
      target_type TEXT NULL,
      target_id TEXT NULL,
      target_label TEXT NULL,
      reason TEXT NULL,
      details JSONB NOT NULL DEFAULT '{}'::jsonb,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_admin_actions_created_idx ON market.admin_actions (created_at DESC, id DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_admin_actions_target_idx ON market.admin_actions (target_type, target_id, created_at DESC)`);

  // Sign-up abuse. One inbox, one account: the address as its inbox sees it (services/emailRules.js),
  // unique. Accounts that already share one are reported, not failed: the oldest keeps it. Salted
  // hashes of the sign-up address and each session's last one, to link alts (services/ipHash.js).
  // When a username last changed, for the 7-day rename cooldown (profileDb.js).
  await pool.query(`
    ALTER TABLE market.users
      ADD COLUMN IF NOT EXISTS email_normalized TEXT NULL,
      ADD COLUMN IF NOT EXISTS signup_ip_hash TEXT NULL,
      ADD COLUMN IF NOT EXISTS username_changed_at TIMESTAMPTZ NULL
  `);
  await pool.query(`ALTER TABLE market.user_sessions ADD COLUMN IF NOT EXISTS last_ip_hash TEXT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_users_signup_ip_hash_idx ON market.users (signup_ip_hash) WHERE signup_ip_hash IS NOT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_user_sessions_last_ip_hash_idx ON market.user_sessions (last_ip_hash) WHERE last_ip_hash IS NOT NULL`);
  await require("./services/emailRules").backfillEmailNormalized(pool);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS market_users_email_normalized_uidx ON market.users (email_normalized) WHERE email_normalized IS NOT NULL`);

  // Who holds a stock: the post-trade leaderboard refresh (every 2 s while trading), the weekly
  // evaluation's dividends and buybacks, holder counts. The table's key starts with user_id, so those
  // read every holding. Positions sold to zero keep their row, hence the predicate. Built without
  // CONCURRENTLY: at launch it is one row per player per stock held (about a thousand), milliseconds.
  await pool.query(`
    CREATE INDEX IF NOT EXISTS market_portfolio_holdings_asset_holders_idx
      ON market.portfolio_holdings (asset_id, user_id) WHERE quantity > 0
  `);
  // Superseded by market_user_leaderboard_current_rank_idx: no query sorts by (total_equity, user_id)
  // alone, and every leaderboard refresh writes to each index on the table.
  await pool.query(`DROP INDEX IF EXISTS market.market_user_leaderboard_current_equity_idx`);

  // A HoloNews thumbnail an admin took off (services/holonewsThumbnails.js removeThumbnail): the story
  // shows no picture, and holonews doesn't draw a new one until an admin asks for one.
  await pool.query(`ALTER TABLE info.member_news ADD COLUMN IF NOT EXISTS thumbnail_removed_at TIMESTAMPTZ NULL`);
  // The stories an admin pinned to the top of the home page, in their order (articleDb.setFrontPagePins).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS content.front_page_pins (
      article_id BIGINT PRIMARY KEY REFERENCES content.articles(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      pinned_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      pinned_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  // Players who linked their account on the original NASFAQ (services/v1Link.js): one v1 account to one
  // v2 account. The figures are a snapshot taken when they linked, kept for when v1 is gone.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.v1_account_links (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL UNIQUE REFERENCES market.users(id) ON DELETE CASCADE,
      v1_user_id UUID NOT NULL UNIQUE,
      v1_username TEXT NOT NULL,
      v1_joined_at TIMESTAMPTZ NOT NULL,
      peak_net_worth NUMERIC(50,2) NULL,
      peak_at TIMESTAMPTZ NULL,
      net_worth NUMERIC(50,2) NULL,
      rank INTEGER NULL,
      rank_of INTEGER NULL,
      hats INTEGER NOT NULL DEFAULT 0,
      items INTEGER NOT NULL DEFAULT 0,
      show_on_profile BOOLEAN NOT NULL DEFAULT true,
      linked_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_v1_account_links_linked_idx ON market.v1_account_links (linked_at DESC, id DESC)`);
  // Each time a player starts linking and how it ended, for the admin numbers. reason says why it
  // didn't work; a row still 'started' after expires_at was abandoned.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.v1_link_attempts (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      session_id BIGINT NOT NULL,
      nonce_hash TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'started' CHECK (status IN ('started', 'linked', 'failed')),
      reason TEXT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      expires_at TIMESTAMPTZ NOT NULL,
      finished_at TIMESTAMPTZ NULL
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_v1_link_attempts_user_idx ON market.v1_link_attempts (user_id, created_at DESC, id DESC)`);

  // Announcement popups (services/announcements.js), and which players have dismissed each one.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.announcements (
      id BIGSERIAL PRIMARY KEY,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      button_label TEXT NULL,
      button_link TEXT NULL,
      audience TEXT NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'signed_in', 'signed_out')),
      hide_from_v1_linked BOOLEAN NOT NULL DEFAULT false,
      starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      ends_at TIMESTAMPTZ NULL,
      retired_at TIMESTAMPTZ NULL,
      created_by BIGINT NULL REFERENCES market.users(id) ON DELETE SET NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.announcement_dismissals (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      announcement_id BIGINT NOT NULL REFERENCES market.announcements(id) ON DELETE CASCADE,
      dismissed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, announcement_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_announcement_dismissals_announcement_idx ON market.announcement_dismissals (announcement_id)`);
  // Announcements the site ships with, each added once. This table remembers that, so one an admin
  // later edits or deletes stays that way when this runs again on the next deploy.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.announcement_seeds (
      seed_key TEXT PRIMARY KEY,
      seeded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  const seed = require("./services/announcements").V1_LINK_SEED;
  await pool.query(
    `
    WITH first_time AS (
      INSERT INTO market.announcement_seeds (seed_key) VALUES ($1) ON CONFLICT (seed_key) DO NOTHING RETURNING seed_key
    )
    INSERT INTO market.announcements (title, body, button_label, button_link, audience, hide_from_v1_linked)
    SELECT $2::text, $3::text, $4::text, $5::text, $6::text, $7::boolean FROM first_time
  `,
    [seed.key, seed.title, seed.body, seed.button_label, seed.button_link, seed.audience, seed.hide_from_v1_linked]
  );

  // Chat popups (services/chatNotify.js). A row in user_notify_rooms is a choice the player made;
  // rooms they've only posted in have no row. since_message_id is where a room they chose starts
  // counting as unread, so choosing a busy room doesn't open at 99+.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.user_notify_settings (
      user_id BIGINT PRIMARY KEY REFERENCES market.users(id) ON DELETE CASCADE,
      enabled BOOLEAN NOT NULL DEFAULT true,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.user_notify_rooms (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      channel_id BIGINT NOT NULL REFERENCES chat.channels(id) ON DELETE CASCADE,
      notify BOOLEAN NOT NULL,
      since_message_id BIGINT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, channel_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS chat_user_notify_rooms_channel_idx ON chat.user_notify_rooms (channel_id)`);
  // One player muting another: no popups or bell pings from them, and their messages collapse.
  // Nothing to do with an admin's mute (chat.user_moderation_actions), which stops someone posting.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat.user_mutes (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      muted_user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, muted_user_id),
      CONSTRAINT chat_user_mutes_not_self CHECK (user_id <> muted_user_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS chat_user_mutes_muted_idx ON chat.user_mutes (muted_user_id)`);

  // The first-days guide (services/firstDays.js) shows until this passes or the player closes it. Only
  // accounts made after it shipped get a date (auth.createUser), so players already on v2 never see it.
  await pool.query(`ALTER TABLE market.users ADD COLUMN IF NOT EXISTS first_days_until TIMESTAMPTZ NULL`);

  // Why each tick moved a stock (services/tickDrivers.js), written when the tick lands. reasons_json
  // is public (kind and wording, from public numbers only); driver_state_json is the private split of
  // the distance the tick closed, carried into the next tick, and no public query reads it.
  await pool.query(`
    ALTER TABLE market.asset_adjustment_intervals
      ADD COLUMN IF NOT EXISTS reasons_json JSONB NULL,
      ADD COLUMN IF NOT EXISTS driver_state_json JSONB NULL
  `);

  // Referral links (services/referrals.js). Each player's code is made the first time they ask for
  // their link. signup_source is a plain tag a sign-up arrived with (?ref=v1-email), for counting.
  await pool.query(`ALTER TABLE market.users ADD COLUMN IF NOT EXISTS referral_code TEXT NULL`);
  await pool.query(`CREATE UNIQUE INDEX IF NOT EXISTS market_users_referral_code_key ON market.users (referral_code) WHERE referral_code IS NOT NULL`);
  await pool.query(`ALTER TABLE market.users ADD COLUMN IF NOT EXISTS signup_source TEXT NULL`);
  // One row per account that signed up through someone's link. status is the new player's side
  // (pending until their first stock fill); referrer_status is the sharer's, which can wait on its
  // own (account too new, unverified, weekly cap) and is tried again at referrer_retry_at.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.referrals (
      id BIGSERIAL PRIMARY KEY,
      referrer_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      referee_id BIGINT NOT NULL UNIQUE REFERENCES market.users(id) ON DELETE CASCADE,
      via TEXT NOT NULL DEFAULT 'link',
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'refused', 'expired')),
      reason TEXT NULL,
      referee_cash NUMERIC NOT NULL DEFAULT 0,
      referee_credit NUMERIC NOT NULL DEFAULT 0,
      referee_paid_at TIMESTAMPTZ NULL,
      referrer_status TEXT NULL CHECK (referrer_status IN ('waiting', 'paid', 'refused')),
      referrer_reason TEXT NULL,
      referrer_retry_at TIMESTAMPTZ NULL,
      referrer_cash NUMERIC NOT NULL DEFAULT 0,
      referrer_credit NUMERIC NOT NULL DEFAULT 0,
      referrer_paid_at TIMESTAMPTZ NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      decided_at TIMESTAMPTZ NULL,
      CONSTRAINT market_referrals_not_self CHECK (referrer_id <> referee_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_referrals_referrer_idx ON market.referrals (referrer_id, created_at DESC)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_referrals_referrer_paid_idx ON market.referrals (referrer_id, referrer_paid_at) WHERE referrer_paid_at IS NOT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_referrals_open_idx ON market.referrals (id) WHERE status = 'pending' OR referrer_status = 'waiting'`);

  // The days (New York) each player was signed in on the site, for daily and weekly actives and
  // retention on /admin/analytics. auth.getAuthenticatedUser adds today's row when it marks a
  // session seen. The first time, it's filled in from what's already there: sessions, sign-ups and
  // the things players do.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_active_days (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      PRIMARY KEY (user_id, day)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_user_active_days_day_idx ON market.user_active_days (day, user_id)`);
  const { rows: activeDays } = await pool.query(`SELECT EXISTS (SELECT 1 FROM market.user_active_days) AS filled`);
  if (!activeDays[0].filled) {
    const day = (column) => `(${column} AT TIME ZONE 'America/New_York')::date`;
    const sources = [
      ["market.users", `SELECT id, ${day("created_at")} FROM market.users`],
      ["market.user_sessions", `SELECT user_id, ${day("created_at")} FROM market.user_sessions UNION SELECT user_id, ${day("last_seen_at")} FROM market.user_sessions WHERE last_seen_at IS NOT NULL`],
      ["market.trade_orders", `SELECT user_id, ${day("requested_at")} FROM market.trade_orders`],
      ["games.blackjack_bets", `SELECT user_id, ${day("created_at")} FROM games.blackjack_bets`],
      ["games.card_pulls", `SELECT user_id, ${day("created_at")} FROM games.card_pulls`],
      ["games.gacha_pulls", `SELECT user_id, ${day("created_at")} FROM games.gacha_pulls`],
      ["games.pvp_match_players", `SELECT user_id, ${day("joined_at")} FROM games.pvp_match_players`],
      ["market.prediction_market_trades", `SELECT taker_user_id, ${day("matched_at")} FROM market.prediction_market_trades WHERE taker_user_id IS NOT NULL`],
      ["chat.messages", `SELECT author_id, ${day("created_at")} FROM chat.messages WHERE author_id IS NOT NULL`],
    ];
    for (const [table, select] of sources) {
      const { rows: present } = await pool.query(`SELECT to_regclass($1) IS NOT NULL AS present`, [table]);
      if (!present[0].present) continue;
      await pool.query(`
        INSERT INTO market.user_active_days (user_id, day)
        SELECT DISTINCT s.user_id, s.day FROM (${select}) AS s(user_id, day)
        JOIN market.users u ON u.id = s.user_id
        ON CONFLICT DO NOTHING
      `);
    }
  }

  // Signed-out visits, counted by the site's own beacon (POST /api/site/here, services/visits.js):
  // a hash salted afresh each day (the salt is thrown away after two days), the page path and the
  // referring site's host. No address, no cookie. Rows older than VISIT_RETENTION_DAYS are deleted.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.site_visits (
      day DATE NOT NULL,
      visitor_hash TEXT NOT NULL,
      path TEXT NOT NULL,
      referrer_host TEXT NULL,
      views INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY (day, visitor_hash, path)
    )
  `);

  // The daily check-in (services/checkins.js): Credit once a day, more while the player is on a trade
  // streak. The unique key is what keeps it to one claim per player per day, whatever races.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.daily_checkins (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      checkin_day DATE NOT NULL,
      streak_days INTEGER NOT NULL,
      reward NUMERIC NOT NULL,
      claimed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT daily_checkins_user_day_key UNIQUE (user_id, checkin_day),
      CONSTRAINT daily_checkins_streak_check CHECK (streak_days >= 0),
      CONSTRAINT daily_checkins_reward_check CHECK (reward > 0)
    )
  `);
  // Every oshi pick and change (services/oshi.js). kind: 'first_pick' (none before, ever), 'change'
  // (the once-every-30-days one) or 'clear' (back to no oshi, always allowed). The 30-day rule counts
  // 'change' rows; the weekly evaluation's oshi protection wants no row of any kind during the week.
  // An oshi picked before this table existed has no row and counts as long-held.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.user_oshi_changes (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      asset_id_before BIGINT NULL REFERENCES market.market_assets(id) ON DELETE SET NULL,
      asset_id_after BIGINT NULL REFERENCES market.market_assets(id) ON DELETE SET NULL,
      kind TEXT NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      CONSTRAINT user_oshi_changes_kind_check CHECK (kind IN ('first_pick', 'change', 'clear'))
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_user_oshi_changes_user_idx ON market.user_oshi_changes (user_id, changed_at DESC)`);
  // A share fee the oshi protection skipped: protected_quantity of the holding paid nothing, and
  // waived is the fee those shares would have paid (positive). amount stays what was charged.
  await pool.query(`
    ALTER TABLE market.dividend_payouts
      ADD COLUMN IF NOT EXISTS protected_quantity NUMERIC NOT NULL DEFAULT 0,
      ADD COLUMN IF NOT EXISTS waived NUMERIC NOT NULL DEFAULT 0
  `);

  // Prediction pools and margin (docs/design/predictions-pools.md): pool columns and tables, the
  // bookie flag, and the auto pool templates (off).
  await applyPoolsSchema(pool);

  // The Wire shows a headline that names a player only while that player may be named
  // (services/wire/players.js), going by meta.user_id. UR pulls and card sales written before
  // they kept it get it from the pull or sale their dedupe_key points at. A sale whose buyer's
  // account is gone names nobody and stays without one. Rows that have it already are skipped.
  await pool.query(`
    UPDATE content.wire_items w SET meta = w.meta || jsonb_build_object('user_id', p.user_id)
    FROM games.card_pulls p
    WHERE w.kind = 'ur_pull' AND NOT (w.meta ? 'user_id')
      AND p.id = CASE WHEN w.dedupe_key ~ '^pull:[0-9]{1,18}$' THEN substr(w.dedupe_key, 6)::bigint END
  `);
  await pool.query(`
    UPDATE content.wire_items w SET meta = w.meta || jsonb_build_object('user_id', s.buyer_id)
    FROM games.card_sales s
    WHERE w.kind = 'exchange_sale' AND NOT (w.meta ? 'user_id') AND s.buyer_id IS NOT NULL
      AND s.id = CASE WHEN w.dedupe_key ~ '^sale:[0-9]{1,18}$' THEN substr(w.dedupe_key, 6)::bigint END
  `);

  // The source tag on the link a signed-out visitor arrived by (?ref=vt-banner; services/visits.js),
  // so /admin/analytics can set visitors next to sign-ups for each tag.
  await pool.query(`ALTER TABLE market.site_visits ADD COLUMN IF NOT EXISTS source TEXT NULL`);

  // The first market date whose fair values carry the server-side daily factor (services/targetNudge.js),
  // recorded by the first regular settlement that runs with MARKET_TARGET_SECRET set. Earlier days
  // stay as they were on a rebuild. Not part of the public market status.
  await pool.query(`ALTER TABLE market.market_runtime_state ADD COLUMN IF NOT EXISTS target_nudge_from DATE NULL`);
  // Notification settings (services/notificationSettings.js): one row per player who has changed
  // one, off for anyone without a row. A new channel or reminder (email, say) is a new column here.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.notification_preferences (
      user_id BIGINT PRIMARY KEY REFERENCES market.users(id) ON DELETE CASCADE,
      checkin_reminder_push BOOLEAN NOT NULL DEFAULT false,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // Browsers and phones a player turned push on in (services/webPush.js). The endpoint is the push
  // service's address for that one browser: personal data, never logged or sent back to the site.
  // One row per endpoint: a browser shared by two accounts belongs to whoever subscribed it last.
  // A push service answering 404 or 410 means the browser dropped it, and the row is deleted.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.push_subscriptions (
      id BIGSERIAL PRIMARY KEY,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      device_label TEXT NOT NULL DEFAULT '',
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_success_at TIMESTAMPTZ NULL,
      CONSTRAINT push_subscriptions_endpoint_key UNIQUE (endpoint)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_push_subscriptions_user_idx ON market.push_subscriptions (user_id)`);
  // The daily check-in reminder (services/checkinReminders.js): one row per player per New York day,
  // written before anything is sent, so a player is reminded at most once a day however many API
  // pods race. delivered counts the devices that took it.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.checkin_reminder_sends (
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      day DATE NOT NULL,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      delivered INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, day)
    )
  `);
  // Push for the bell (services/pushNotifications.js): one switch per group of notification kinds
  // (notifications.js KIND_GROUPS), all off until the player turns one on.
  await pool.query(`
    ALTER TABLE market.notification_preferences
      ADD COLUMN IF NOT EXISTS push_market BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS push_bets BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS push_social BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS push_exchange BOOLEAN NOT NULL DEFAULT false
  `);
  // Bell notifications waiting to go out as pushes, queued after the notification committed. The
  // scheduler claims rows (claimed_at) before it sends anything, so a push goes out at most once
  // however many pods race; a crash after the claim loses that push rather than sending it twice.
  // Claimed rows are kept a day, then deleted.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.push_queue (
      id BIGSERIAL PRIMARY KEY,
      notification_id BIGINT NOT NULL REFERENCES market.notifications(id) ON DELETE CASCADE,
      user_id BIGINT NOT NULL REFERENCES market.users(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      push_group TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL DEFAULT '',
      href TEXT NULL,
      queued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      claimed_at TIMESTAMPTZ NULL,
      CONSTRAINT push_queue_notification_key UNIQUE (notification_id)
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_push_queue_pending_idx ON market.push_queue (id) WHERE claimed_at IS NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_push_queue_user_kind_idx ON market.push_queue (user_id, kind) WHERE claimed_at IS NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_push_queue_claimed_idx ON market.push_queue (claimed_at) WHERE claimed_at IS NOT NULL`);

  // Display settings (services/displaySettings.js, the Display section of /settings): one row per
  // player who has picked one. time_zone is how clock times show: 'market' (New York market time) or
  // 'local' (the browser's own zone). NULL, or no row, means they haven't picked, so times show in
  // New York time and the one-time "show them in your time?" prompt may still ask.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.display_preferences (
      user_id BIGINT PRIMARY KEY REFERENCES market.users(id) ON DELETE CASCADE,
      time_zone TEXT NULL CHECK (time_zone IN ('market', 'local')),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);

  // The market package (services/marketPackage.js, behind the market-package flag). Growth: one row
  // per market date its regular settlement recorded, log_growth being the growth so far that fair
  // values carry on that date (services/fairValueGrowth.js). Empty until the package first goes on.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.fair_value_growth (
      market_date DATE PRIMARY KEY,
      log_growth DOUBLE PRECISION NOT NULL,
      per_day DOUBLE PRECISION NOT NULL DEFAULT 0,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  // Each spread change the settlement made at an Open (marketPackage.syncSpreads): the price chart
  // works a fill's mid out from the spread in force when it landed (marketDb.getAssetCandles).
  await pool.query(`
    CREATE TABLE IF NOT EXISTS market.asset_spread_changes (
      id BIGSERIAL PRIMARY KEY,
      asset_id BIGINT NOT NULL REFERENCES market.market_assets(id) ON DELETE CASCADE,
      old_spread_bps INTEGER NOT NULL,
      new_spread_bps INTEGER NOT NULL,
      changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
    )
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_asset_spread_changes_asset_idx ON market.asset_spread_changes (asset_id, changed_at)`);
  // The holder dividend each review paid (on top of the ranked dividend or fee, already in amount and
  // in the payout's total): per share for the stock, and what one holder got.
  await pool.query(`ALTER TABLE market.weekly_asset_evaluations ADD COLUMN IF NOT EXISTS holder_per_share NUMERIC NOT NULL DEFAULT 0`);
  await pool.query(`ALTER TABLE market.dividend_payouts ADD COLUMN IF NOT EXISTS holder_amount NUMERIC NOT NULL DEFAULT 0`);

  // The supply hold (services/marketSupply.js, behind the supply-hold flag): shares players sold that
  // aren't for sale again until the tick that releases them, [{ "at": ISO time, "shares": n }]. Part
  // of treasury_supply; only the shares a buy can take leave them out.
  await pool.query(`ALTER TABLE market.market_assets ADD COLUMN IF NOT EXISTS supply_holds JSONB NOT NULL DEFAULT '[]'::jsonb`);

  // Device ids for linking alts (services/deviceId.js; read by services/altWatch.js): the hash of the
  // nasfaq_device cookie the account signed up from, and the one each session last used. They stay
  // empty until DEVICE_COOKIE is on.
  await pool.query(`ALTER TABLE market.users ADD COLUMN IF NOT EXISTS signup_device_hash TEXT NULL`);
  await pool.query(`ALTER TABLE market.user_sessions ADD COLUMN IF NOT EXISTS last_device_hash TEXT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_users_signup_device_hash_idx ON market.users (signup_device_hash) WHERE signup_device_hash IS NOT NULL`);
  await pool.query(`CREATE INDEX IF NOT EXISTS market_user_sessions_last_device_hash_idx ON market.user_sessions (last_device_hash) WHERE last_device_hash IS NOT NULL`);
}

module.exports = { applySchema };
