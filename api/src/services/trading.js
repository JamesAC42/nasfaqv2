const schedulerHealth = require("./schedulerHealth");
const DEFAULT_TRADING_FEE_RATE = 0.01;
const DEFAULT_TRANSIENT_IMPACT_WEIGHT = 0.7;
const DEFAULT_PERSISTENT_IMPACT_WEIGHT = 0.15;
const DEFAULT_EXECUTION_SLIPPAGE_WEIGHT = 0.5;
const DEFAULT_LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL = 180;
const DEFAULT_LIVE_ORDER_BATCH_LIMIT = 500;
const DEFAULT_LIVE_ORDER_WORKER_CONCURRENCY = 4;
const DEFAULT_LIVE_ORDER_SCHEDULER_INTERVAL_MS = 1_000;
const DEFAULT_LIVE_ORDER_HOLD_MARGIN = 0.05;
const LIVE_ORDER_SCHEDULER_LOCK_KEY = 9_204_003;
// A wallet or holding row someone else holds for this long sends the chunk to the row-by-row path,
// where only the orders that need that row wait for it.
const LIVE_ORDER_CHUNK_LOCK_TIMEOUT_MS = 3_000;
// The newest fills each landing tells every open tab about. A tape shows 80 rows and pages the rest in;
// past this size the event would only cost bandwidth (every socket gets a copy).
const LIVE_ORDER_LANDING_TRADES = 200;
const marketState = require("./marketState");
const supply = require("./marketSupply");
const netWorth = require("./netWorth");
const marketPackage = require("./marketPackage");
const achievements = require("./achievements");
const liveOrderBatch = require("./liveOrderBatch");
const pgNumeric = require("./pgNumeric");
const { ensureUserCashAccount, getStarterCash, getStarterCredit, openUserCashAccount } = require("./portfolioCash");
const economy = require("./economy");
const { publishMarketEvent } = require("./marketEvents");
const { invalidateMarketAssetsCache } = require("../marketCache");
const { invalidateCachedJson } = require("../responseCache");

function getTradingFeeRate() {
  const parsed = Number(process.env.MARKET_TRADING_FEE_RATE || DEFAULT_TRADING_FEE_RATE);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_TRADING_FEE_RATE;
}

const TRANSIENT_IMPACT_WEIGHT = Number(process.env.MARKET_TRANSIENT_IMPACT_WEIGHT || DEFAULT_TRANSIENT_IMPACT_WEIGHT);
const PERSISTENT_IMPACT_WEIGHT = Number(process.env.MARKET_PERSISTENT_IMPACT_WEIGHT || DEFAULT_PERSISTENT_IMPACT_WEIGHT);
const EXECUTION_SLIPPAGE_WEIGHT = Number(process.env.MARKET_EXECUTION_SLIPPAGE_WEIGHT || DEFAULT_EXECUTION_SLIPPAGE_WEIGHT);
const LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL = Math.max(
  1,
  Number(
    process.env.MARKET_LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL ||
    // The name env.example used until May 2026: an older environment may still set it.
    process.env.MARKET_LIVE_ORDER_SHARE_LIMIT_PER_TICK ||
      DEFAULT_LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL
  )
);
const LIVE_ORDER_BATCH_LIMIT = Math.max(1, Number(process.env.MARKET_LIVE_ORDER_BATCH_LIMIT || DEFAULT_LIVE_ORDER_BATCH_LIMIT));
// A queued buy takes its estimated cost (plus this margin, for the price moving before the batch)
// out of spendable cash when it's placed, so cash promised to orders can't go to anything else. The
// batch charges the real price and gives back the rest; a cancel or a rejection gives it all back.
const LIVE_ORDER_HOLD_MARGIN = Math.max(0, Number(process.env.MARKET_LIVE_ORDER_HOLD_MARGIN || DEFAULT_LIVE_ORDER_HOLD_MARGIN) || 0);
const LIVE_ORDER_WORKER_CONCURRENCY = Math.max(
  1,
  Number(process.env.MARKET_LIVE_ORDER_WORKER_CONCURRENCY || DEFAULT_LIVE_ORDER_WORKER_CONCURRENCY)
);

function toNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function requirePositiveQuantity(quantity) {
  const parsed = Number(quantity);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    const error = new Error("invalid_quantity");
    error.code = "invalid_quantity";
    throw error;
  }
  return parsed;
}

function invalidQuantity() {
  const error = new Error("invalid_quantity");
  error.code = "invalid_quantity";
  return error;
}

function computeNextLiveOrderTick(now = new Date()) {
  const tickMs = 10 * 60 * 1000;
  return new Date((Math.floor(now.getTime() / tickMs) + 1) * tickMs);
}

function computeLiveMidPrice(fairPrice, persistentOffset, transientOffset) {
  const fair = Math.max(Number(fairPrice || 0), 0.000001);
  return fair * Math.exp(persistentOffset + transientOffset);
}

/**
 * The mid an order fills from: the stored one, the price every page shows (the last trade, tick or
 * settlement wrote it). The transient offset is restated so the offsets agree with that mid, the way
 * the ticks restate it, and a trade's shock then moves the price from exactly there. Only a stock
 * with no stored mid (just reset) prices from its offsets.
 */
function startingQuote(asset, fairPrice) {
  const fair = Math.max(Number(fairPrice || 0), 0.000001);
  const persistentOffset = toNumber(asset.current_persistent_offset, 0);
  const storedMid = toNumber(asset.current_mid_price, 0);
  if (storedMid > 0) {
    return { mid: storedMid, persistentOffset, transientOffset: Math.log(storedMid / fair) - persistentOffset };
  }
  const transientOffset = toNumber(asset.current_transient_offset, 0);
  return { mid: computeLiveMidPrice(fair, persistentOffset, transientOffset), persistentOffset, transientOffset };
}

function computeShockPct(quantity, liquidityDepth) {
  const q = Math.max(Number(quantity || 0), 0);
  const depth = Math.max(Number(liquidityDepth || 0), 1);
  return q / depth;
}

function applyTradeShock({ side, quantity, liquidityDepth, persistentOffset, transientOffset }) {
  const shock = computeShockPct(quantity, liquidityDepth);
  const sign = side === "buy" ? 1 : -1;

  return {
    persistentOffset: persistentOffset + sign * (PERSISTENT_IMPACT_WEIGHT * shock),
    transientOffset: transientOffset + sign * (TRANSIENT_IMPACT_WEIGHT * shock),
  };
}

function computeExecutionPrice({ side, bidPrice, askPrice, quantity, liquidityDepth }) {
  const shock = computeShockPct(quantity, liquidityDepth);
  const slip = EXECUTION_SLIPPAGE_WEIGHT * shock;

  if (side === "buy") {
    return askPrice * (1 + slip);
  }

  return bidPrice * (1 - slip);
}

function computeQuotes(midPrice, spreadBps) {
  const spreadPct = Math.max(toNumber(spreadBps, 0), 0) / 10000;
  return {
    bidPrice: midPrice * (1 - spreadPct / 2),
    askPrice: midPrice * (1 + spreadPct / 2),
  };
}

/** The fee rate a buy pays: none with the market package on (marketPackage.js), the trading fee otherwise. */
function buyFeeRate() {
  return marketPackage.isOn() ? 0 : getTradingFeeRate();
}

/** What buying one share costs at this stock's mid price, fee included: the ask and its slippage, plus the fee. */
function oneShareCost(asset) {
  const { bidPrice, askPrice } = computeQuotes(toNumber(asset.current_mid_price, 0), asset.spread_bps);
  return computeExecutionPrice({ side: "buy", bidPrice, askPrice, quantity: 1, liquidityDepth: asset.liquidity_depth }) * (1 + buyFeeRate());
}

async function getLockedAssetBySymbol(client, symbol, { lock = true } = {}) {
  const { rows } = await client.query(
    `
    SELECT
      a.id,
      a.symbol,
      a.display_name,
      c.icon,
      c.color,
      a.status,
      a.current_mid_price,
      a.current_bid_price,
      a.current_ask_price,
      a.current_premium_pct,
      a.current_fair_value,
      a.current_fair_value_raw,
      a.current_daily_emission,
      a.current_persistent_offset,
      a.current_transient_offset,
      a.offsets_updated_at,
      a.circulating_supply,
      a.treasury_supply,
      a.max_supply,
      a.broker_buffer_pct,
      a.supply_holds,
      a.trading_state,
      a.liquidity_depth,
      a.spread_bps,
      a.latest_snapshot_date,
      a.latest_snapshot_id
    FROM market.market_assets a
    JOIN yt.youtube_channels c
      ON c.youtube_channel_id = a.youtube_channel_id
    WHERE a.symbol = $1
    ${lock ? "FOR UPDATE OF a" : ""}
  `,
    [symbol]
  );

  return rows[0] || null;
}

async function getLockedHolding(client, userId, assetId) {
  const { rows } = await client.query(
    `
    SELECT user_id, asset_id, quantity, avg_cost_basis
    FROM market.portfolio_holdings
    WHERE user_id = $1 AND asset_id = $2
    FOR UPDATE
  `,
    [userId, assetId]
  );
  return rows[0] || null;
}

async function createOrder(client, { userId, assetId, side, quantity, bidPrice, askPrice }) {
  const { rows } = await client.query(
    `
    INSERT INTO market.trade_orders (
      user_id,
      asset_id,
      side,
      order_type,
      requested_quantity,
      filled_quantity,
      status,
      quote_bid_at_submit,
      quote_ask_at_submit,
      updated_at
    ) VALUES ($1,$2,$3,'market',$4,$4,'filled',$5,$6,now())
    RETURNING id
  `,
    [userId, assetId, side, quantity, bidPrice, askPrice]
  );
  return rows[0].id;
}

async function markExistingOrderFilled(client, { orderId, quantity, bidPrice, askPrice, liveOrderBatchId = null }) {
  const { rows } = await client.query(
    `
    UPDATE market.trade_orders
    SET
      filled_quantity = $2,
      status = 'filled',
      quote_bid_at_submit = COALESCE(quote_bid_at_submit, $3),
      quote_ask_at_submit = COALESCE(quote_ask_at_submit, $4),
      live_order_batch_id = COALESCE($5, live_order_batch_id),
      updated_at = now()
    WHERE id = $1
      AND status = 'pending'
    RETURNING id
  `,
    [orderId, quantity, bidPrice, askPrice, liveOrderBatchId]
  );
  if (!rows[0]) {
    const error = new Error("live_order_not_pending");
    error.code = "live_order_not_pending";
    throw error;
  }
  return rows[0].id;
}

async function createFill(client, fill) {
  const { rows } = await client.query(
    `
    INSERT INTO market.trade_fills (
      order_id,
      asset_id,
      user_id,
      ts,
      side,
      price,
      quantity,
      gross_cash,
      fee_cash,
      net_cash,
      counterparty_type
    ) VALUES ($1,$2,$3,now(),$4,$5,$6,$7,$8,$9,'treasury')
    RETURNING id, ts
  `,
    [
      fill.orderId,
      fill.assetId,
      fill.userId,
      fill.side,
      fill.price,
      fill.quantity,
      fill.grossCash,
      fill.feeCash,
      fill.netCash,
    ]
  );
  return rows[0];
}

async function insertLedgerEntry(client, entry) {
  await client.query(
    `
    INSERT INTO market.ledger_entries (
      user_id,
      asset_id,
      entry_type,
      quantity_delta,
      cash_delta,
      credit_delta,
      reference_type,
      reference_id
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
  `,
    [
      entry.userId,
      entry.assetId,
      entry.entryType,
      entry.quantityDelta,
      entry.cashDelta,
      entry.creditDelta || 0,
      entry.referenceType,
      entry.referenceId,
    ]
  );
}

/**
 * Moves cash between a player's spendable balance and what's held for their queued buys: a positive
 * amount holds, a negative one gives it back. The caller holds the cash row's lock.
 */
async function moveHeldCash(client, { userId, assetId, orderId, amount }) {
  if (!(Math.abs(amount) > 0)) return;
  await client.query(
    `
    UPDATE market.portfolio_cash_balances
    SET cash_balance = cash_balance - $2, held_cash = held_cash + $2, updated_at = now()
    WHERE user_id = $1
  `,
    [userId, amount]
  );
  await insertLedgerEntry(client, {
    userId,
    assetId,
    entryType: amount > 0 ? "order_cash_hold" : "order_cash_release",
    quantityDelta: 0,
    cashDelta: -amount,
    referenceType: "trade_order",
    referenceId: orderId,
  });
}

/** Gives back what a queued order held (it was cancelled or rejected). */
async function releaseOrderHold(client, order) {
  const held = toNumber(order?.held_cash, 0);
  if (!(held > 0)) return;
  await ensureUserCashAccount(client, order.user_id);
  await moveHeldCash(client, { userId: order.user_id, assetId: order.asset_id, orderId: order.id, amount: -held });
}

/** Shares already promised to queued sells of this stock. */
async function sumPendingSellShares(client, { userId, assetId }) {
  const { rows } = await client.query(
    `
    SELECT COALESCE(SUM(requested_quantity), 0) AS shares
    FROM market.trade_orders
    WHERE user_id = $1
      AND asset_id = $2
      AND side = 'sell'
      AND order_type = 'live_market'
      AND status = 'pending'
  `,
    [userId, assetId]
  );
  return toNumber(rows[0]?.shares, 0);
}

async function updateCashBalance(client, userId, nextCashBalance) {
  await client.query(
    `
    UPDATE market.portfolio_cash_balances
    SET cash_balance = $2, updated_at = now()
    WHERE user_id = $1
  `,
    [userId, nextCashBalance]
  );
}

async function upsertHolding(client, { userId, assetId, quantity, avgCostBasis }) {
  await client.query(
    `
    INSERT INTO market.portfolio_holdings (
      user_id,
      asset_id,
      quantity,
      avg_cost_basis,
      updated_at
    ) VALUES ($1,$2,$3,$4,now())
    ON CONFLICT (user_id, asset_id)
    DO UPDATE SET
      quantity = EXCLUDED.quantity,
      avg_cost_basis = EXCLUDED.avg_cost_basis,
      updated_at = now()
  `,
    [userId, assetId, quantity, avgCostBasis]
  );
}

async function getUserTradeIdentity(client, userId) {
  const { rows } = await client.query(
    `
    SELECT id, username, profile_color
    FROM market.users
    WHERE id = $1
    LIMIT 1
  `,
    [userId]
  );

  return rows[0] || null;
}

async function updateAssetAfterTrade(client, asset, {
  side,
  quantity,
  executionPrice,
  fairPrice,
  now,
  marketDate,
  persistentOffset,
  transientOffset,
}) {
  const nextOffsets = applyTradeShock({
    side,
    quantity,
    liquidityDepth: asset.liquidity_depth,
    persistentOffset,
    transientOffset,
  });
  const nextMid = computeLiveMidPrice(fairPrice, nextOffsets.persistentOffset, nextOffsets.transientOffset);
  const nextPremium = fairPrice > 0 ? (nextMid - fairPrice) / fairPrice : 0;
  const quotes = computeQuotes(nextMid, asset.spread_bps);

  await client.query(
    `
    UPDATE market.market_assets
    SET
      current_mid_price = $2,
      current_bid_price = $3,
      current_ask_price = $4,
      current_premium_pct = $5,
      current_persistent_offset = $6,
      current_transient_offset = $7,
      offsets_updated_at = $8,
      updated_at = now()
    WHERE id = $1
  `,
    [asset.id, nextMid, quotes.bidPrice, quotes.askPrice, nextPremium, nextOffsets.persistentOffset, nextOffsets.transientOffset, now]
  );

  if (asset.latest_snapshot_id && marketDate) {
    await client.query(
      `
      UPDATE market.asset_daily_market_state
      SET
        mid_close = $3,
        mid_high = GREATEST(COALESCE(mid_high, mid_open), $3),
        mid_low = LEAST(COALESCE(mid_low, mid_open), $3),
        bid_close = $4,
        ask_close = $5,
        premium_close_pct = $6,
        volume_shares = volume_shares + $7,
        volume_cash = volume_cash + $8,
        trade_count = trade_count + 1,
        updated_at = now()
      WHERE asset_id = $1
        AND market_date = $2
    `,
      [asset.id, marketDate, nextMid, quotes.bidPrice, quotes.askPrice, nextPremium, quantity, executionPrice * quantity]
    );
  }

  return {
    mid_price: nextMid,
    bid_price: quotes.bidPrice,
    ask_price: quotes.askPrice,
    premium_pct: nextPremium,
    persistent_offset: nextOffsets.persistentOffset,
    transient_offset: nextOffsets.transientOffset,
  };
}

/** A sell into a buyback: the price stays frozen; the broker's tally and the day's volume move. */
async function recordBuybackSale(client, asset, buyback, { quantity, executionPrice, grossCash, marketDate }) {
  await client.query(
    `UPDATE market.asset_buybacks SET shares_bought = shares_bought + $2, cash_paid = cash_paid + $3 WHERE id = $1`,
    [buyback.id, quantity, grossCash]
  );
  if (asset.latest_snapshot_id && marketDate) {
    await client.query(
      `
      UPDATE market.asset_daily_market_state
      SET volume_shares = volume_shares + $3, volume_cash = volume_cash + $4, trade_count = trade_count + 1, updated_at = now()
      WHERE asset_id = $1 AND market_date = $2
    `,
      [asset.id, marketDate, quantity, executionPrice * quantity]
    );
  }
  return {
    mid_price: toNumber(asset.current_mid_price, 0),
    bid_price: toNumber(asset.current_bid_price, 0),
    ask_price: toNumber(asset.current_ask_price, 0),
    premium_pct: toNumber(asset.current_premium_pct, 0),
    persistent_offset: toNumber(asset.current_persistent_offset, 0),
    transient_offset: toNumber(asset.current_transient_offset, 0),
    buyback_price: executionPrice,
  };
}

async function getLockedPendingLiveOrder(client, orderId) {
  const { rows } = await client.query(
    `
    SELECT
      o.id,
      o.user_id,
      o.asset_id,
      o.side,
      o.requested_quantity,
      o.held_cash,
      o.execute_after,
      a.symbol
    FROM market.trade_orders o
    JOIN market.market_assets a ON a.id = o.asset_id
    WHERE o.id = $1
      AND o.order_type = 'live_market'
      AND o.status = 'pending'
    FOR UPDATE OF o
  `,
    [orderId]
  );
  return rows[0] || null;
}

async function executeOrder(pool, {
  userId,
  symbol,
  side,
  quantity,
  redis = null,
  existingOrderId = null,
  liveOrderBatchId = null,
  refreshDerivedState = true,
}) {
  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    let effectiveUserId = userId;
    let effectiveSymbol = symbol;
    let effectiveSide = side;
    let effectiveQuantity = quantity;
    // What a queued buy set aside when it was placed: spendable again for this fill.
    let heldCash = 0;
    // The batch a queued order fills in (the supply hold reads it); a direct order fills now.
    let orderAt = null;

    if (existingOrderId) {
      const pendingOrder = await getLockedPendingLiveOrder(client, existingOrderId);
      if (!pendingOrder) {
        const error = new Error("live_order_not_pending");
        error.code = "live_order_not_pending";
        throw error;
      }
      effectiveUserId = pendingOrder.user_id;
      effectiveSymbol = pendingOrder.symbol;
      effectiveSide = pendingOrder.side;
      effectiveQuantity = pendingOrder.requested_quantity;
      heldCash = toNumber(pendingOrder.held_cash, 0);
      orderAt = pendingOrder.execute_after ? new Date(pendingOrder.execute_after) : null;
    }

    const status = await marketState.getMarketStatusWithClient(client);
    if (status && !status.is_trading_open) {
      const error = new Error("market_closed");
      error.code = "market_closed";
      error.marketStatus = status;
      throw error;
    }

    let parsedQuantity = requirePositiveQuantity(effectiveQuantity);
    const asset = await getLockedAssetBySymbol(client, effectiveSymbol);
    if (!asset) {
      const error = new Error("asset_not_found");
      error.code = "asset_not_found";
      throw error;
    }
    // A stock with no fair value yet would otherwise trade at the $0.000001 price floor.
    if (asset.status !== "active" || !(toNumber(asset.current_fair_value, 0) > 0)) {
      const error = new Error("asset_not_active");
      error.code = "asset_not_active";
      throw error;
    }

    // Supply: buys take the broker's shares for sale (a partial fill takes the last of them); a
    // stock in a buyback takes no buys and pays the broker's buyback price for sells.
    let buyback = null;
    if (asset.trading_state === "buyback") {
      if (effectiveSide === "buy") {
        const error = new Error("buyback_frozen");
        error.code = "buyback_frozen";
        throw error;
      }
      buyback = await supply.getActiveBuyback(client, asset.id, { lock: true });
    }
    // Shares sold since the last tick aren't for sale to an order placed before it (the supply hold).
    const fillNow = new Date();
    if (effectiveSide === "buy") {
      const forSale = Math.floor(supply.sharesForSale(asset, orderAt ?? fillNow) * 1e6) / 1e6;
      if (!(forSale > 0)) {
        const error = new Error("sold_out");
        error.code = "sold_out";
        throw error;
      }
      parsedQuantity = Math.min(parsedQuantity, forSale);
    }

    const cashAccount = await ensureUserCashAccount(client, effectiveUserId);
    const holding = await getLockedHolding(client, effectiveUserId, asset.id);
    const feeRate = getTradingFeeRate();
    const now = fillNow;
    // The market package (marketPackage.js): buys pay no fee, a sale pays it on the shares it takes
    // from the last day's buys (newest first). Read with the holding locked, so no fill lands between.
    const packageOn = marketPackage.isOn();
    const lots =
      packageOn && effectiveSide === "sell"
        ? marketPackage.recentLots((await marketPackage.loadRecentFills(client, [[effectiveUserId, asset.id]], now)).get(`${Number(effectiveUserId)}:${Number(asset.id)}`), now)
        : [];
    const fairPrice = Math.max(toNumber(asset.current_fair_value, 0), 0.000001);
    const { mid: startingMid, persistentOffset, transientOffset } = startingQuote(asset, fairPrice);
    const liveMidBefore = buyback ? toNumber(asset.current_mid_price, 0) : startingMid;
    const quotesBefore = computeQuotes(liveMidBefore, asset.spread_bps);
    // In a buyback the offer only pays on shares held before its cutoff (not the ones added after).
    const late = buyback ? (await supply.lateSharesFor(client, buyback.id, [effectiveUserId])).get(Number(effectiveUserId)) ?? 0 : 0;
    const executablePrice = buyback
      ? supply.buybackFillPrice(asset, buyback, parsedQuantity, now, supply.offerSharesFor(holding?.quantity, late))
      : computeExecutionPrice({
          side: effectiveSide,
          bidPrice: quotesBefore.bidPrice,
          askPrice: quotesBefore.askPrice,
          quantity: parsedQuantity,
          liquidityDepth: asset.liquidity_depth,
        });
    if (!(executablePrice > 0)) {
      const error = new Error("invalid_quote");
      error.code = "invalid_quote";
      throw error;
    }

    const grossCash = executablePrice * parsedQuantity;
    const { feeCash } = marketPackage.fillFee({ side: effectiveSide, price: executablePrice, quantity: parsedQuantity, feeRate, lots, held: toNumber(holding?.quantity, 0), on: packageOn });
    // The trading fee comes out of Credit first, Cash covering the rest; a sale also earns a little
    // Credit (services/economy.js).
    const creditBalance = toNumber(cashAccount.credit_balance, 0);
    const feeFromCredit = Math.min(Math.max(creditBalance, 0), feeCash);
    const feeFromCash = feeCash - feeFromCredit;
    const creditEarned = effectiveSide === "sell" ? Math.round(grossCash * economy.SETTINGS.sellCreditRate * 100) / 100 : 0;

    if (effectiveSide === "buy" && toNumber(cashAccount.cash_balance, 0) + heldCash < grossCash + feeFromCash) {
      const error = new Error("insufficient_cash");
      error.code = "insufficient_cash";
      throw error;
    }

    if (effectiveSide === "sell") {
      const currentQty = toNumber(holding?.quantity, 0);
      if (currentQty < parsedQuantity) {
        const error = new Error("insufficient_holdings");
        error.code = "insufficient_holdings";
        throw error;
      }
    }

    const orderId = existingOrderId
      ? await markExistingOrderFilled(client, {
          orderId: existingOrderId,
          quantity: parsedQuantity,
          bidPrice: quotesBefore.bidPrice,
          askPrice: quotesBefore.askPrice,
          liveOrderBatchId,
        })
      : await createOrder(client, {
          userId: effectiveUserId,
          assetId: asset.id,
          side: effectiveSide,
          quantity: parsedQuantity,
          bidPrice: quotesBefore.bidPrice,
          askPrice: quotesBefore.askPrice,
        });

    const fillRow = await createFill(client, {
      orderId,
      assetId: asset.id,
      userId: effectiveUserId,
      side: effectiveSide,
      price: executablePrice,
      quantity: parsedQuantity,
      grossCash,
      feeCash,
      netCash: effectiveSide === "buy" ? -(grossCash + feeCash) : grossCash - feeCash,
    });

    // The order's hold comes back first; the fill below then charges the real cost.
    if (heldCash > 0) {
      await moveHeldCash(client, { userId: effectiveUserId, assetId: asset.id, orderId, amount: -heldCash });
    }
    const currentCash = toNumber(cashAccount.cash_balance, 0) + heldCash;
    const currentQuantity = toNumber(holding?.quantity, 0);
    const currentAvgCost = toNumber(holding?.avg_cost_basis, 0);
    const costBasisSold = effectiveSide === "sell" ? currentAvgCost * parsedQuantity : null;

    let nextCash = currentCash;
    let nextQuantity = currentQuantity;
    let nextAvgCost = currentAvgCost;

    if (effectiveSide === "buy") {
      nextCash = currentCash - grossCash - feeFromCash;
      nextQuantity = currentQuantity + parsedQuantity;
      nextAvgCost =
        nextQuantity > 0
          ? ((currentQuantity * currentAvgCost) + grossCash + feeCash) / nextQuantity
          : 0;

      await insertLedgerEntry(client, {
        userId: effectiveUserId,
        assetId: asset.id,
        entryType: "buy_asset_credit",
        quantityDelta: parsedQuantity,
        cashDelta: 0,
        referenceType: "trade_fill",
        referenceId: fillRow.id,
      });
      await insertLedgerEntry(client, {
        userId: effectiveUserId,
        assetId: asset.id,
        entryType: "buy_cash_debit",
        quantityDelta: 0,
        cashDelta: -grossCash,
        referenceType: "trade_fill",
        referenceId: fillRow.id,
      });
      // A fill that paid no fee (the market package) gets no fee row.
      if (!packageOn || feeCash > 0) {
        await insertLedgerEntry(client, {
          userId: effectiveUserId,
          assetId: asset.id,
          entryType: "trade_fee",
          quantityDelta: 0,
          cashDelta: -feeFromCash,
          creditDelta: -feeFromCredit,
          referenceType: "trade_fill",
          referenceId: fillRow.id,
        });
      }
    } else {
      nextCash = currentCash + grossCash - feeFromCash;
      nextQuantity = currentQuantity - parsedQuantity;
      nextAvgCost = nextQuantity > 0 ? currentAvgCost : 0;

      await insertLedgerEntry(client, {
        userId: effectiveUserId,
        assetId: asset.id,
        entryType: "sell_asset_debit",
        quantityDelta: -parsedQuantity,
        cashDelta: 0,
        referenceType: "trade_fill",
        referenceId: fillRow.id,
      });
      await insertLedgerEntry(client, {
        userId: effectiveUserId,
        assetId: asset.id,
        entryType: "sell_cash_credit",
        quantityDelta: 0,
        cashDelta: grossCash,
        referenceType: "trade_fill",
        referenceId: fillRow.id,
      });
      if (!packageOn || feeCash > 0) {
        await insertLedgerEntry(client, {
          userId: effectiveUserId,
          assetId: asset.id,
          entryType: "trade_fee",
          quantityDelta: 0,
          cashDelta: -feeFromCash,
          creditDelta: -feeFromCredit,
          referenceType: "trade_fill",
          referenceId: fillRow.id,
        });
      }
      if (creditEarned > 0) {
        await insertLedgerEntry(client, {
          userId: effectiveUserId,
          assetId: asset.id,
          entryType: "sell_credit",
          quantityDelta: 0,
          cashDelta: 0,
          creditDelta: creditEarned,
          referenceType: "trade_fill",
          referenceId: fillRow.id,
        });
      }
    }

    await updateCashBalance(client, effectiveUserId, nextCash);
    const nextCredit = creditBalance - feeFromCredit + creditEarned;
    if (feeFromCredit > 0 || creditEarned > 0) {
      await client.query(`UPDATE market.portfolio_cash_balances SET credit_balance = $2, updated_at = now() WHERE user_id = $1`, [effectiveUserId, nextCredit]);
    }
    await upsertHolding(client, {
      userId: effectiveUserId,
      assetId: asset.id,
      quantity: nextQuantity,
      avgCostBasis: nextAvgCost,
    });

    const updatedQuote = buyback
      ? await recordBuybackSale(client, asset, buyback, {
          quantity: parsedQuantity,
          executionPrice: executablePrice,
          grossCash,
          marketDate: status?.last_settlement_market_date || null,
        })
      : await updateAssetAfterTrade(client, asset, {
          side: effectiveSide,
          quantity: parsedQuantity,
          executionPrice: executablePrice,
          fairPrice,
          now,
          marketDate: status?.last_settlement_market_date || null,
          persistentOffset,
          transientOffset,
        });
    // A sale's shares wait for the next tick after its batch (the supply hold); a buy leaves the holds be.
    const shareDelta = effectiveSide === "buy" ? parsedQuantity : -parsedQuantity;
    const holdsAfter = effectiveSide === "sell" ? supply.holdsAfterFill(asset, { delta: shareDelta, soldAt: orderAt ?? now, now }) : null;
    await supply.moveShares(client, asset.id, shareDelta, holdsAfter);
    // The stock's supply after this fill, for the live floor (sold out, shares left for sale, held back).
    const heldAfter = Math.max(0, toNumber(asset.circulating_supply, 0) + shareDelta);
    const assetAfter = { ...asset, circulating_supply: heldAfter, treasury_supply: Math.max(0, toNumber(asset.max_supply, 0) - heldAfter), supply_holds: holdsAfter ?? asset.supply_holds };
    const supplyAfter = {
      circulating_supply: heldAfter,
      shares_for_sale: supply.sharesForSale(assetAfter, now),
      ...supply.holdView(assetAfter, now),
      trading_state: asset.trading_state || "open",
    };
    Object.assign(updatedQuote, supplyAfter);

    const userIdentity = await getUserTradeIdentity(client, effectiveUserId);
    await client.query("COMMIT");

    if (refreshDerivedState) {
      netWorth.queueLeaderboardRefresh(pool, asset.id, { extraUserIds: [effectiveUserId] });
    }

    void publishMarketEvent(redis, {
      type: "market.trade_fill",
      trade: {
        id: fillRow.id,
        order_id: orderId,
        user_id: effectiveUserId,
        username: userIdentity?.username || null,
        profile_color: userIdentity?.profile_color || null,
        asset_id: asset.id,
        symbol: asset.symbol,
        display_name: asset.display_name,
        icon: asset.icon || null,
        color: asset.color || null,
        ts: fillRow.ts,
        side: effectiveSide,
        price: executablePrice,
        quantity: parsedQuantity,
        requested_quantity: requirePositiveQuantity(effectiveQuantity),
        buyback: Boolean(buyback),
        gross_cash: grossCash,
        fee_cash: feeCash,
        net_cash: effectiveSide === "buy" ? -(grossCash + feeCash) : grossCash - feeCash,
        counterparty_type: "treasury",
      },
      quote: {
        asset_id: asset.id,
        symbol: asset.symbol,
        display_name: asset.display_name,
        mid_price: updatedQuote.mid_price,
        bid_price: updatedQuote.bid_price,
        ask_price: updatedQuote.ask_price,
        premium_pct: updatedQuote.premium_pct,
        circulating_supply: supplyAfter.circulating_supply,
        shares_for_sale: supplyAfter.shares_for_sale,
        held_back: supplyAfter.held_back,
        held_back_until: supplyAfter.held_back_until,
        trading_state: supplyAfter.trading_state,
        updated_at: fillRow.ts,
      },
      market_status: {
        current_market_date: status?.current_market_date || null,
        last_settlement_market_date: status?.last_settlement_market_date || null,
        is_trading_open: Boolean(status?.is_trading_open),
      },
    });

    // Streaks and achievements are checked off the order path, a player at a time (achievements/index.js).
    achievements.queueTradeFill(pool, {
      userId: effectiveUserId,
      fillId: fillRow.id,
      filledAt: fillRow.ts,
    });

    return {
      order_id: orderId,
      fill_id: fillRow.id,
      filled_quantity: parsedQuantity,
      executed_price: executablePrice,
      fee: feeCash,
      total_cost: effectiveSide === "buy" ? grossCash + feeCash : null,
      total_proceeds: effectiveSide === "sell" ? grossCash - feeCash : null,
      cost_basis_sold: costBasisSold,
      realized_pnl: effectiveSide === "sell" ? (grossCash - feeCash) - (costBasisSold || 0) : null,
      side: effectiveSide,
      symbol: asset.symbol,
      updated_holdings: {
        quantity: nextQuantity,
        avg_cost_basis: nextAvgCost,
      },
      updated_cash_balance: nextCash,
      updated_credit_balance: nextCredit,
      fee_from_credit: feeFromCredit,
      credit_earned: creditEarned,
      updated_quote: updatedQuote,
      filled_at: fillRow.ts,
    };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** YYYY-MM-DD for a DATE column (node-pg gives a local-midnight Date) or a string. */
function toDateKey(value) {
  if (!value) return null;
  if (value instanceof Date) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`;
  }
  return String(value).slice(0, 10);
}

/**
 * The tick window from the clock alone: the market day starts at the 09:00 ET Open tick, then
 * Lunch 15:00, Late 21:00 and Overnight 03:00 (which still belongs to the previous market day).
 */
function clockLiveOrderInterval(now = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hourCycle: "h23" })
      .formatToParts(now)
      .map((part) => [part.type, part.value])
  );
  const hour = Number(parts.hour);
  const today = `${parts.year}-${parts.month}-${parts.day}`;
  if (hour >= 9) return { marketDate: today, intervalKey: hour < 15 ? "open" : hour < 21 ? "lunch" : "late", scheduledAt: null };
  const previous = new Date(Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day) - 1)).toISOString().slice(0, 10);
  return { marketDate: previous, intervalKey: hour < 3 ? "late" : "overnight", scheduledAt: null };
}

/** When the current tick window ends (the next Open/Lunch/Late/Overnight tick), to the minute. */
function nextLiveOrderWindowAt(now = new Date()) {
  const current = clockLiveOrderInterval(now);
  const start = Math.ceil(now.getTime() / 60_000) * 60_000;
  for (let minute = 0; minute <= 7 * 60; minute++) {
    const at = new Date(start + minute * 60_000);
    const next = clockLiveOrderInterval(at);
    if (next.intervalKey !== current.intervalKey || next.marketDate !== current.marketDate) return at;
  }
  return null;
}

/**
 * The window the per-player share limit counts against. Uses the settled market day's tick schedule
 * when the market date is current; if the daily settlement hasn't advanced it (a stalled scheduler, or
 * a local database without YouTube data), falls back to the clock so the limit still resets every tick
 * instead of piling up in one window forever.
 */
async function resolveLiveOrderInterval(client, { statusMarketDate, now = new Date() }) {
  const clock = clockLiveOrderInterval(now);
  if (toDateKey(statusMarketDate) !== clock.marketDate) return clock;
  return getCurrentLiveOrderInterval(client, { marketDate: statusMarketDate, now });
}

async function getCurrentLiveOrderInterval(client, { marketDate, now = new Date() } = {}) {
  if (!marketDate) {
    return { marketDate: null, intervalKey: "open", scheduledAt: null };
  }

  const { rows } = await client.query(
    `
    WITH session AS (
      SELECT id, market_date
      FROM market.adjustment_sessions
      WHERE market_date = $1
      ORDER BY id DESC
      LIMIT 1
    ),
    interval_schedule AS (
      SELECT
        i.interval_key,
        MIN(i.scheduled_at) AS scheduled_at
      FROM market.asset_adjustment_intervals i
      JOIN session s ON s.id = i.session_id
      GROUP BY i.interval_key
    )
    SELECT interval_key, scheduled_at
    FROM interval_schedule
    WHERE scheduled_at <= $2
    ORDER BY scheduled_at DESC
    LIMIT 1
  `,
    [marketDate, now.toISOString()]
  );

  if (rows[0]) {
    return {
      marketDate,
      intervalKey: rows[0].interval_key,
      scheduledAt: rows[0].scheduled_at,
    };
  }

  return { marketDate, intervalKey: "open", scheduledAt: null };
}

async function sumLiveOrderSharesForTick(client, { userId, executeAfter }) {
  const { rows } = await client.query(
    `
    SELECT COALESCE(SUM(requested_quantity), 0) AS share_count
    FROM market.trade_orders
    WHERE user_id = $1
      AND order_type = 'live_market'
      AND status = 'pending'
      AND execute_after IS NOT DISTINCT FROM $2::timestamptz
  `,
    [userId, executeAfter]
  );
  return Number(rows[0]?.share_count || 0);
}

async function sumLiveOrderSharesForInterval(client, { userId, marketDate, intervalKey }) {
  // A pending order holds everything it asked for. A filled order counts only what filled: one for
  // 110 that got 81 because the stock ran out gives the other 29 back. Rounded up, so a fractional
  // fill never leaves a fractional allowance.
  const { rows } = await client.query(
    `
    SELECT COALESCE(SUM(
      CASE WHEN status = 'filled' THEN LEAST(requested_quantity, CEIL(COALESCE(filled_quantity, requested_quantity)))
      ELSE requested_quantity END
    ), 0) AS share_count
    FROM market.trade_orders
    WHERE user_id = $1
      AND order_type = 'live_market'
      AND status IN ('pending', 'filled')
      AND submitted_market_date IS NOT DISTINCT FROM $2::date
      AND submitted_interval_key IS NOT DISTINCT FROM $3
  `,
    [userId, marketDate, intervalKey]
  );
  return Number(rows[0]?.share_count || 0);
}

/**
 * A player's share allowance for the current tick window, across all stocks: what their next order
 * can still use. Counts the orders submitLiveOrder counts (pending ones in full, filled ones by what
 * filled; cancelled and rejected ones give their shares back), so the two never disagree.
 */
async function getLiveOrderAllowance(pool, { userId, now = new Date() }) {
  const status = await marketState.getMarketStatus(pool);
  const statusMarketDate = status?.last_settlement_market_date || status?.current_market_date || null;
  const interval = await resolveLiveOrderInterval(pool, { statusMarketDate, now });
  const used = await sumLiveOrderSharesForInterval(pool, {
    userId,
    marketDate: interval.marketDate,
    intervalKey: interval.intervalKey,
  });
  return {
    limit: LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL,
    used,
    remaining: Math.max(0, LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL - used),
    window: interval.intervalKey,
    resets_at: nextLiveOrderWindowAt(now)?.toISOString() ?? null,
  };
}

async function lockLiveOrderInterval(client, { userId, marketDate, intervalKey }) {
  await client.query(
    `
    SELECT pg_advisory_xact_lock(
      hashtext($1)::integer,
      hashtext($2)::integer
    )
  `,
    [String(userId), String(`${marketDate || "none"}/${intervalKey || "none"}`)]
  );
}

async function submitLiveOrder(pool, { userId, symbol, side, quantity, redis = null }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const status = await marketState.getMarketStatusWithClient(client);
    if (status && !status.is_trading_open) {
      const error = new Error("market_closed");
      error.code = "market_closed";
      error.marketStatus = status;
      throw error;
    }

    const normalizedSide = String(side || "").toLowerCase();
    if (!["buy", "sell"].includes(normalizedSide)) {
      const error = new Error("invalid_side");
      error.code = "invalid_side";
      throw error;
    }

    // Orders are for whole shares. A sale may also be everything you have left, fraction and all
    // (checked below, once the holding is read).
    const parsedQuantity = requirePositiveQuantity(quantity);
    if (normalizedSide === "buy" && !Number.isInteger(parsedQuantity)) throw invalidQuantity();
    const asset = await getLockedAssetBySymbol(client, symbol, { lock: false });
    if (!asset) {
      const error = new Error("asset_not_found");
      error.code = "asset_not_found";
      throw error;
    }
    // A stock with no fair value yet would otherwise trade at the $0.000001 price floor.
    if (asset.status !== "active" || !(toNumber(asset.current_fair_value, 0) > 0)) {
      const error = new Error("asset_not_active");
      error.code = "asset_not_active";
      throw error;
    }

    if (normalizedSide === "buy" && asset.trading_state === "buyback") {
      const error = new Error("buyback_frozen");
      error.code = "buyback_frozen";
      throw error;
    }
    // Against the order's own batch: shares held until a tick at or after it aren't its to take.
    if (normalizedSide === "buy" && !(supply.sharesForSale(asset, computeNextLiveOrderTick(new Date())) > 0)) {
      const error = new Error("sold_out");
      error.code = "sold_out";
      throw error;
    }

    const cashAccount = await ensureUserCashAccount(client, userId);
    // Credit below zero (margin, a void) never stops a stock order: the market is the way back up.
    const holding = await getLockedHolding(client, userId, asset.id);
    const now = new Date();
    const fairPrice = Math.max(toNumber(asset.current_fair_value, 0), 0.000001);
    const { mid: liveMidBefore } = startingQuote(asset, fairPrice);
    const quotesBefore = computeQuotes(liveMidBefore, asset.spread_bps);
    const activeBuyback = asset.trading_state === "buyback" ? await supply.getActiveBuyback(client, asset.id) : null;
    // Selling into a buyback: the shares the offer still pays on, after the sells already queued (they fill first).
    const late = activeBuyback ? (await supply.lateSharesFor(client, activeBuyback.id, [userId])).get(Number(userId)) ?? 0 : 0;
    const queuedFirst = activeBuyback && normalizedSide === "sell" ? await sumPendingSellShares(client, { userId, assetId: asset.id }) : 0;
    const indicativePrice = activeBuyback
      ? supply.buybackFillPrice(asset, activeBuyback, parsedQuantity, now, supply.offerSharesFor(toNumber(holding?.quantity, 0) - queuedFirst, late))
      : computeExecutionPrice({
          side: normalizedSide,
          bidPrice: quotesBefore.bidPrice,
          askPrice: quotesBefore.askPrice,
          quantity: parsedQuantity,
          liquidityDepth: asset.liquidity_depth,
        });
    if (!(indicativePrice > 0)) {
      const error = new Error("invalid_quote");
      error.code = "invalid_quote";
      throw error;
    }

    const indicativeGrossCash = indicativePrice * parsedQuantity;
    // Only a buy's estimate matters here (what it holds); with the market package on, buys pay no fee.
    const indicativeFeeCash = indicativeGrossCash * buyFeeRate();
    // The fee comes out of Credit first, so Cash only has to cover the rest of it.
    const indicativeFeeFromCash = Math.max(0, indicativeFeeCash - Math.max(0, toNumber(cashAccount.credit_balance, 0)));
    if (normalizedSide === "buy" && toNumber(cashAccount.cash_balance, 0) < indicativeGrossCash + indicativeFeeFromCash) {
      const error = new Error("insufficient_cash");
      error.code = "insufficient_cash";
      throw error;
    }
    if (normalizedSide === "sell") {
      // Shares already in queued sells aren't available to another one.
      const queuedShares = await sumPendingSellShares(client, { userId, assetId: asset.id });
      const available = toNumber(holding?.quantity, 0) - queuedShares;
      // A fraction only clears out what's left (a partial fill can leave one), never part of a share.
      if (!Number.isInteger(parsedQuantity) && Math.abs(parsedQuantity - available) > 1e-9) throw invalidQuantity();
      if (available < parsedQuantity) {
        const error = new Error("insufficient_holdings");
        error.code = "insufficient_holdings";
        error.queuedShares = queuedShares;
        throw error;
      }
    }

    // A buy holds its estimated cost and a margin, or all the cash there is if that's less (it
    // covers the estimate either way: checked above).
    const heldCash =
      normalizedSide === "buy" ? Math.min(toNumber(cashAccount.cash_balance, 0), (indicativeGrossCash + indicativeFeeFromCash) * (1 + LIVE_ORDER_HOLD_MARGIN)) : 0;

    const statusMarketDate = status?.last_settlement_market_date || status?.current_market_date || null;
    const interval = await resolveLiveOrderInterval(client, { statusMarketDate, now });
    const executeAfter = computeNextLiveOrderTick(now);
    const executeAfterIso = executeAfter.toISOString();
    await lockLiveOrderInterval(client, {
      userId,
      marketDate: interval.marketDate,
      intervalKey: interval.intervalKey,
    });
    const submittedShares = await sumLiveOrderSharesForInterval(client, {
      userId,
      marketDate: interval.marketDate,
      intervalKey: interval.intervalKey,
    });
    const remainingShares = Math.max(0, LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL - submittedShares);
    if (parsedQuantity > remainingShares) {
      const error = new Error("live_order_limit_exceeded");
      error.code = "live_order_limit_exceeded";
      error.limit = LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL;
      error.submittedShares = submittedShares;
      error.remainingShares = remainingShares;
      error.windowKey = interval.intervalKey;
      error.resetsAt = nextLiveOrderWindowAt(now)?.toISOString() ?? null;
      throw error;
    }

    const { rows } = await client.query(
      `
      INSERT INTO market.trade_orders (
        user_id,
        asset_id,
        side,
        order_type,
        requested_quantity,
        filled_quantity,
        status,
        quote_bid_at_submit,
        quote_ask_at_submit,
        execute_after,
        submitted_market_date,
        submitted_interval_key,
        metadata_json,
        held_cash,
        updated_at
      ) VALUES ($1,$2,$3,'live_market',$4,0,'pending',$5,$6,$7,$8,$9,$10::jsonb,$11,now())
      RETURNING id, requested_at
    `,
      [
        userId,
        asset.id,
        normalizedSide,
        parsedQuantity,
        quotesBefore.bidPrice,
        quotesBefore.askPrice,
        executeAfterIso,
        interval.marketDate,
        interval.intervalKey,
        JSON.stringify({
          queued_mid_price: roundForMetadata(liveMidBefore),
          queued_indicative_price: roundForMetadata(indicativePrice),
          queued_fee_rate: normalizedSide === "buy" ? buyFeeRate() : getTradingFeeRate(),
          live_order_share_limit: LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL,
          submitted_interval_scheduled_at: interval.scheduledAt || null,
        }),
        heldCash,
      ]
    );
    await moveHeldCash(client, { userId, assetId: asset.id, orderId: rows[0].id, amount: heldCash });

    await client.query("COMMIT");

    const order = {
      order_id: rows[0].id,
      user_id: userId,
      status: "pending",
      order_type: "live_market",
      side: normalizedSide,
      symbol: asset.symbol,
      requested_quantity: parsedQuantity,
      submitted_shares: submittedShares + parsedQuantity,
      remaining_tick_shares: null,
      remaining_interval_shares: Math.max(0, remainingShares - parsedQuantity),
      tick_share_limit: null,
      interval_share_limit: LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL,
      interval_limit: LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL,
      submitted_market_date: interval.marketDate,
      submitted_interval_key: interval.intervalKey,
      execute_after: executeAfterIso,
      quote_bid_at_submit: quotesBefore.bidPrice,
      quote_ask_at_submit: quotesBefore.askPrice,
      indicative_price: indicativePrice,
      requested_at: rows[0].requested_at,
    };

    void publishMarketEvent(redis, {
      type: "market.live_order_queued",
      order,
    });

    // The player's own copy also says what it held and the cash left to spend.
    return { ...order, held_cash: heldCash, cash_balance: toNumber(cashAccount.cash_balance, 0) - heldCash };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

function roundForMetadata(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return null;
  return Number(parsed.toFixed(8));
}

function isLiveOrderRejectionCode(code) {
  return [
    "market_closed",
    "asset_not_found",
    "asset_not_active",
    "insufficient_cash",
    "insufficient_holdings",
    "invalid_quote",
    "invalid_quantity",
    "live_order_not_pending",
    "sold_out",
    "buyback_frozen",
  ].includes(String(code || ""));
}

async function rejectLiveOrder(pool, { orderId, reason, liveOrderBatchId = null }) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `
      UPDATE market.trade_orders
      SET
        status = 'rejected',
        rejection_reason = $2,
        live_order_batch_id = COALESCE($3, live_order_batch_id),
        updated_at = now()
      WHERE id = $1
        AND status = 'pending'
        AND order_type = 'live_market'
      RETURNING
        id,
        user_id,
        asset_id,
        side,
        order_type,
        requested_quantity,
        filled_quantity,
        status,
        quote_bid_at_submit,
        quote_ask_at_submit,
        rejection_reason,
        execute_after,
        live_order_batch_id,
        submitted_market_date,
        submitted_interval_key,
        held_cash,
        requested_at,
        updated_at
    `,
      [orderId, reason, liveOrderBatchId]
    );
    const order = rows[0] || null;
    if (order) await releaseOrderHold(client, order);
    await client.query("COMMIT");
    return order;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function cancelLiveOrder(pool, { orderId, userId, redis = null }) {
  const client = await pool.connect();
  let order = null;
  try {
    await client.query("BEGIN");
    const { rows } = await client.query(
      `UPDATE market.trade_orders
       SET status = 'cancelled', updated_at = now()
       WHERE id = $1
         AND user_id = $2
         AND status = 'pending'
         AND order_type = 'live_market'
       RETURNING
         id,
         user_id,
         asset_id,
         side,
         order_type,
         requested_quantity,
         filled_quantity,
         status,
         quote_bid_at_submit,
         quote_ask_at_submit,
         rejection_reason,
         execute_after,
         live_order_batch_id,
         submitted_market_date,
         submitted_interval_key,
         held_cash,
         requested_at,
         updated_at`,
      [orderId, userId]
    );
    order = rows[0] || null;
    if (!order) {
      const error = new Error("live_order_not_found_or_not_pending");
      error.code = "live_order_not_found_or_not_pending";
      throw error;
    }
    await releaseOrderHold(client, order);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }

  const assetSnapshot = await getOrderAssetSnapshot(pool, order.id);

  void publishMarketEvent(redis, {
    type: "market.live_order_cancelled",
    order: assetSnapshot || order,
    user_id: userId,
    at: new Date().toISOString(),
  });

  return order;
}

async function getOrderAssetSnapshot(pool, orderId) {
  const { rows } = await pool.query(
    `
    SELECT
      o.id,
      o.user_id,
      o.asset_id,
      a.symbol,
      a.display_name,
      o.side,
      o.order_type,
      o.requested_quantity,
      o.filled_quantity,
      o.status,
      o.quote_bid_at_submit,
      o.quote_ask_at_submit,
      o.rejection_reason,
      o.execute_after,
      o.live_order_batch_id,
      o.submitted_market_date,
      o.submitted_interval_key,
      o.requested_at,
      o.updated_at
    FROM market.trade_orders o
    JOIN market.market_assets a ON a.id = o.asset_id
    WHERE o.id = $1
    LIMIT 1
  `,
    [orderId]
  );
  return rows[0] || null;
}

async function createLiveOrderBatch(pool) {
  const { rows } = await pool.query(
    `
    INSERT INTO market.live_order_batches (status, started_at)
    VALUES ('started', now())
    RETURNING id, started_at
  `
  );
  return rows[0];
}

async function completeLiveOrderBatch(pool, { batchId, attempted, filled, rejected, errorText = null }) {
  await pool.query(
    `
    UPDATE market.live_order_batches
    SET
      status = $2,
      completed_at = clock_timestamp(),
      orders_attempted = $3,
      orders_filled = $4,
      orders_rejected = $5,
      error_text = $6
    WHERE id = $1
  `,
    [batchId, errorText ? "failed" : "completed", attempted, filled, rejected, errorText]
  );
}

async function listDueLiveOrders(pool, { now = new Date(), limit = LIVE_ORDER_BATCH_LIMIT } = {}) {
  const { rows } = await pool.query(
    `
    SELECT id, asset_id, user_id
    FROM market.trade_orders
    WHERE order_type = 'live_market'
      AND status = 'pending'
      AND execute_after <= $1
    ORDER BY execute_after ASC, id ASC
    LIMIT $2
  `,
    [now.toISOString(), limit]
  );
  return rows
    .map((row) => ({
      id: Number(row.id),
      asset_id: Number(row.asset_id),
      user_id: Number(row.user_id),
    }))
    .filter((row) => row.id > 0 && row.asset_id > 0 && row.user_id > 0);
}

async function runWithConcurrency(items, concurrency, worker) {
  const safeConcurrency = Math.max(1, Number(concurrency) || 1);
  let index = 0;

  async function runNext() {
    while (index < items.length) {
      const item = items[index];
      index += 1;
      await worker(item);
    }
  }

  await Promise.all(
    Array.from(
      { length: Math.min(safeConcurrency, items.length) },
      () => runNext()
    )
  );
}

/** `text + number` as a NUMERIC column adds them: exact, and read back the way it's stored. */
function addToNumeric(text, number) {
  return pgNumeric.toString(pgNumeric.add(pgNumeric.parse(text), pgNumeric.parse(number)));
}

/** GREATEST(value, 0) on a pgNumeric value. */
function floorNumericAtZero(value) {
  return pgNumeric.compare(value, pgNumeric.ZERO) < 0 ? pgNumeric.ZERO : value;
}

/**
 * Works out a chunk of due orders in memory, in queue order: each order decides exactly as executeOrder
 * does, against the locked rows as the orders before it left them. Same checks in the same order, same
 * arithmetic, and same text for what's written (test/live-order-batch.test.js holds the two together);
 * only the reads and writes are grouped. `now` is one clock for the whole chunk, so a fill's price
 * depends on the orders ahead of it and not on how long they took to write.
 *
 * Mutates the rows it's given. Returns what to write (liveOrderBatch.writeChunk) and to announce.
 */
function planLiveOrderChunk({ orders, assets, buybacks, lateShares = new Map(), accounts, holdings, identities, status, now, recentFills = new Map() }) {
  const feeRate = getTradingFeeRate();
  // The market package (marketPackage.js): `recentFills` ("userId:assetId" → the last day's fills,
  // oldest first, from lockChunk) say which shares a sale pays the fee on; fills in this chunk join them.
  const packageOn = marketPackage.isOn();
  const marketDate = status?.last_settlement_market_date || null;
  const fills = [];
  const rejections = [];
  const ledger = [];
  const touchedAccounts = new Set();
  const touchedHoldings = new Set();
  const touchedAssets = new Set();
  const dailyByAsset = new Map();
  const buybackTallies = new Map();
  const opened = [];

  const accountOf = (userId) => {
    let account = accounts.get(userId);
    if (!account) {
      account = { user_id: userId, cash_balance: String(getStarterCash()), held_cash: "0", credit_balance: String(getStarterCredit()), opened: true };
      accounts.set(userId, account);
    }
    return account;
  };
  const touchAccount = (account) => {
    touchedAccounts.add(account);
    if (account.opened && !opened.includes(account)) opened.push(account);
  };
  const dailyOf = (assetId) => {
    let daily = dailyByAsset.get(assetId);
    if (!daily) {
      daily = { asset_id: assetId, mid_close: null, mid_high: null, mid_low: null, bid_close: null, ask_close: null, premium_close_pct: null, volume_shares: pgNumeric.ZERO, volume_cash: pgNumeric.ZERO, trade_count: 0 };
      dailyByAsset.set(assetId, daily);
    }
    return daily;
  };
  const reject = (order, reason) => {
    // rejectLiveOrder: the order's hold goes back, in the row's own (exact) arithmetic.
    const orderId = Number(order.id);
    const held = toNumber(order.held_cash, 0);
    if (held > 0) {
      const account = accountOf(Number(order.user_id));
      account.cash_balance = addToNumeric(account.cash_balance, held);
      account.held_cash = addToNumeric(account.held_cash, -held);
      touchAccount(account);
      ledger.push({ userId: Number(order.user_id), assetId: Number(order.asset_id), entryType: "order_cash_release", quantityDelta: 0, cashDelta: held, referenceType: "trade_order", referenceId: orderId });
    }
    rejections.push({ orderId, reason });
  };

  for (const order of orders) {
    try {
      const orderId = Number(order.id);
      const userId = Number(order.user_id);
      const assetId = Number(order.asset_id);
      const side = order.side;
      const heldCash = toNumber(order.held_cash, 0);

      const requested = requirePositiveQuantity(order.requested_quantity);
      let parsedQuantity = requested;
      const asset = assets.get(assetId);
      if (!asset) throw coded("asset_not_found");
      if (asset.status !== "active" || !(toNumber(asset.current_fair_value, 0) > 0)) throw coded("asset_not_active");

      let buyback = null;
      if (asset.trading_state === "buyback") {
        if (side === "buy") throw coded("buyback_frozen");
        buyback = buybacks.get(assetId) || null;
      }
      // The batch this order fills in: the supply hold keeps shares sold since the last tick from it.
      const orderAt = order.execute_after ? new Date(order.execute_after) : now;
      if (side === "buy") {
        const forSale = Math.floor(supply.sharesForSale(asset, orderAt) * 1e6) / 1e6;
        if (!(forSale > 0)) throw coded("sold_out");
        parsedQuantity = Math.min(parsedQuantity, forSale);
      }

      const account = accountOf(userId);
      const holdingKey = `${userId}:${assetId}`;
      const holding = holdings.get(holdingKey) || null;
      const fairPrice = Math.max(toNumber(asset.current_fair_value, 0), 0.000001);
      const { mid: startingMid, persistentOffset, transientOffset } = startingQuote(asset, fairPrice);
      const liveMidBefore = buyback ? toNumber(asset.current_mid_price, 0) : startingMid;
      const quotesBefore = computeQuotes(liveMidBefore, asset.spread_bps);
      const late = buyback ? lateShares.get(`${buyback.id}:${userId}`) ?? 0 : 0;
      const executablePrice = buyback
        ? supply.buybackFillPrice(asset, buyback, parsedQuantity, now, supply.offerSharesFor(holding?.quantity, late))
        : computeExecutionPrice({ side, bidPrice: quotesBefore.bidPrice, askPrice: quotesBefore.askPrice, quantity: parsedQuantity, liquidityDepth: asset.liquidity_depth });
      if (!(executablePrice > 0)) throw coded("invalid_quote");

      const grossCash = executablePrice * parsedQuantity;
      const lots = packageOn && side === "sell" ? marketPackage.recentLots(recentFills.get(holdingKey), now) : [];
      const { feeCash } = marketPackage.fillFee({ side, price: executablePrice, quantity: parsedQuantity, feeRate, lots, held: toNumber(holding?.quantity, 0), on: packageOn });
      const creditBalance = toNumber(account.credit_balance, 0);
      const feeFromCredit = Math.min(Math.max(creditBalance, 0), feeCash);
      const feeFromCash = feeCash - feeFromCredit;
      const creditEarned = side === "sell" ? Math.round(grossCash * economy.SETTINGS.sellCreditRate * 100) / 100 : 0;

      if (side === "buy" && toNumber(account.cash_balance, 0) + heldCash < grossCash + feeFromCash) throw coded("insufficient_cash");
      if (side === "sell" && toNumber(holding?.quantity, 0) < parsedQuantity) throw coded("insufficient_holdings");

      // Everything past here is the fill: the checks above left the rows alone.
      const fill = {
        orderId,
        assetId,
        userId,
        side,
        price: executablePrice,
        quantity: parsedQuantity,
        grossCash,
        feeCash,
        netCash: side === "buy" ? -(grossCash + feeCash) : grossCash - feeCash,
        quoteBid: quotesBefore.bidPrice,
        quoteAsk: quotesBefore.askPrice,
      };

      if (heldCash > 0) {
        account.held_cash = addToNumeric(account.held_cash, -heldCash);
        ledger.push({ userId, assetId, entryType: "order_cash_release", quantityDelta: 0, cashDelta: heldCash, referenceType: "trade_order", referenceId: orderId });
      }
      const currentCash = toNumber(account.cash_balance, 0) + heldCash;
      const currentQuantity = toNumber(holding?.quantity, 0);
      const currentAvgCost = toNumber(holding?.avg_cost_basis, 0);

      let nextCash;
      let nextQuantity;
      let nextAvgCost;
      const onFill = (entry) => ledger.push({ userId, assetId, fillOrderId: orderId, referenceType: "trade_fill", ...entry });
      if (side === "buy") {
        nextCash = currentCash - grossCash - feeFromCash;
        nextQuantity = currentQuantity + parsedQuantity;
        nextAvgCost = nextQuantity > 0 ? (currentQuantity * currentAvgCost + grossCash + feeCash) / nextQuantity : 0;
        onFill({ entryType: "buy_asset_credit", quantityDelta: parsedQuantity, cashDelta: 0 });
        onFill({ entryType: "buy_cash_debit", quantityDelta: 0, cashDelta: -grossCash });
        if (!packageOn || feeCash > 0) onFill({ entryType: "trade_fee", quantityDelta: 0, cashDelta: -feeFromCash, creditDelta: -feeFromCredit });
      } else {
        nextCash = currentCash + grossCash - feeFromCash;
        nextQuantity = currentQuantity - parsedQuantity;
        nextAvgCost = nextQuantity > 0 ? currentAvgCost : 0;
        onFill({ entryType: "sell_asset_debit", quantityDelta: -parsedQuantity, cashDelta: 0 });
        onFill({ entryType: "sell_cash_credit", quantityDelta: 0, cashDelta: grossCash });
        if (!packageOn || feeCash > 0) onFill({ entryType: "trade_fee", quantityDelta: 0, cashDelta: -feeFromCash, creditDelta: -feeFromCredit });
        if (creditEarned > 0) onFill({ entryType: "sell_credit", quantityDelta: 0, cashDelta: 0, creditDelta: creditEarned });
      }

      account.cash_balance = String(nextCash);
      if (feeFromCredit > 0 || creditEarned > 0) account.credit_balance = String(creditBalance - feeFromCredit + creditEarned);
      touchAccount(account);
      holdings.set(holdingKey, { user_id: userId, asset_id: assetId, quantity: nextQuantity, avg_cost_basis: nextAvgCost });
      touchedHoldings.add(holdingKey);
      if (packageOn) {
        if (!recentFills.has(holdingKey)) recentFills.set(holdingKey, []);
        recentFills.get(holdingKey).push({ side, quantity: parsedQuantity, ts: now });
      }

      const tracksDay = Boolean(asset.latest_snapshot_id && marketDate);
      if (buyback) {
        const tally = buybackTallies.get(buyback.id) || { id: buyback.id, shares: pgNumeric.ZERO, cash: pgNumeric.ZERO };
        tally.shares = pgNumeric.add(tally.shares, pgNumeric.parse(parsedQuantity));
        tally.cash = pgNumeric.add(tally.cash, pgNumeric.parse(grossCash));
        buybackTallies.set(buyback.id, tally);
      } else {
        const nextOffsets = applyTradeShock({ side, quantity: parsedQuantity, liquidityDepth: asset.liquidity_depth, persistentOffset, transientOffset });
        const nextMid = computeLiveMidPrice(fairPrice, nextOffsets.persistentOffset, nextOffsets.transientOffset);
        const nextPremium = fairPrice > 0 ? (nextMid - fairPrice) / fairPrice : 0;
        const quotes = computeQuotes(nextMid, asset.spread_bps);
        asset.current_mid_price = nextMid;
        asset.current_bid_price = quotes.bidPrice;
        asset.current_ask_price = quotes.askPrice;
        asset.current_premium_pct = nextPremium;
        asset.current_persistent_offset = nextOffsets.persistentOffset;
        asset.current_transient_offset = nextOffsets.transientOffset;
        asset.offsets_updated_at = now;
        asset.quoteMoved = true;
        if (tracksDay) {
          const daily = dailyOf(assetId);
          daily.mid_close = nextMid;
          daily.mid_high = daily.mid_high === null ? nextMid : Math.max(daily.mid_high, nextMid);
          daily.mid_low = daily.mid_low === null ? nextMid : Math.min(daily.mid_low, nextMid);
          daily.bid_close = quotes.bidPrice;
          daily.ask_close = quotes.askPrice;
          daily.premium_close_pct = nextPremium;
        }
      }
      if (tracksDay) {
        const daily = dailyOf(assetId);
        daily.volume_shares = pgNumeric.add(daily.volume_shares, pgNumeric.parse(parsedQuantity));
        daily.volume_cash = pgNumeric.add(daily.volume_cash, pgNumeric.parse(executablePrice * parsedQuantity));
        daily.trade_count += 1;
      }

      const delta = side === "buy" ? parsedQuantity : -parsedQuantity;
      // A sale's shares wait for the next tick after its batch (supply.holdsAfterFill, as executeOrder).
      if (side === "sell") asset.supply_holds = supply.holdsAfterFill(asset, { delta, soldAt: orderAt, now });
      // What the event reports (doubles), worked out from the supply before this fill moves it.
      const heldAfter = Math.max(0, toNumber(asset.circulating_supply, 0) + delta);
      const assetAfter = { ...asset, circulating_supply: heldAfter, treasury_supply: Math.max(0, toNumber(asset.max_supply, 0) - heldAfter) };
      fill.quote = {
        asset_id: asset.id,
        symbol: asset.symbol,
        display_name: asset.display_name,
        mid_price: buyback ? toNumber(asset.current_mid_price, 0) : asset.current_mid_price,
        bid_price: buyback ? toNumber(asset.current_bid_price, 0) : asset.current_bid_price,
        ask_price: buyback ? toNumber(asset.current_ask_price, 0) : asset.current_ask_price,
        premium_pct: buyback ? toNumber(asset.current_premium_pct, 0) : asset.current_premium_pct,
        circulating_supply: heldAfter,
        shares_for_sale: supply.sharesForSale(assetAfter, now),
        ...supply.holdView(assetAfter, now),
        trading_state: asset.trading_state || "open",
      };
      // supply.moveShares, in the column's exact arithmetic.
      const nextHeld = floorNumericAtZero(pgNumeric.add(pgNumeric.parse(asset.circulating_supply), pgNumeric.parse(delta)));
      asset.circulating_supply = pgNumeric.toString(nextHeld);
      asset.treasury_supply = pgNumeric.toString(floorNumericAtZero(pgNumeric.add(pgNumeric.parse(asset.max_supply), pgNumeric.mul(nextHeld, pgNumeric.parse(-1)))));
      touchedAssets.add(asset);

      const identity = identities.get(userId);
      fill.trade = {
        order_id: order.id,
        user_id: order.user_id,
        username: identity?.username || null,
        profile_color: identity?.profile_color || null,
        asset_id: asset.id,
        symbol: asset.symbol,
        display_name: asset.display_name,
        icon: asset.icon || null,
        color: asset.color || null,
        side,
        price: executablePrice,
        quantity: parsedQuantity,
        requested_quantity: requested,
        buyback: Boolean(buyback),
        gross_cash: grossCash,
        fee_cash: feeCash,
        net_cash: fill.netCash,
        counterparty_type: "treasury",
      };
      fills.push(fill);
    } catch (error) {
      // Anything but a known rejection is a bug here or bad data: the whole chunk goes row by row.
      if (!isLiveOrderRejectionCode(error?.code)) throw error;
      reject(order, error.code);
    }
  }

  return {
    fills,
    rejections,
    ledger,
    openedAccounts: opened,
    accounts: [...touchedAccounts].map((account) => ({ user_id: account.user_id, cash_balance: account.cash_balance, held_cash: account.held_cash, credit_balance: account.credit_balance })),
    holdings: [...touchedHoldings].map((key) => holdings.get(key)).sort((a, b) => a.user_id - b.user_id || a.asset_id - b.asset_id),
    assets: [...touchedAssets].map((asset) => ({
      id: asset.id,
      ...(asset.quoteMoved
        ? {
            mid: asset.current_mid_price,
            bid: asset.current_bid_price,
            ask: asset.current_ask_price,
            premium: asset.current_premium_pct,
            persistent_offset: asset.current_persistent_offset,
            transient_offset: asset.current_transient_offset,
            offsets_updated_at: asset.offsets_updated_at.toISOString(),
          }
        : {}),
      circulating_supply: asset.circulating_supply,
      treasury_supply: asset.treasury_supply,
      supply_holds: supply.holdsOf(asset).map((hold) => ({ at: new Date(hold.at).toISOString(), shares: hold.shares })),
    })),
    dailyStates: [...dailyByAsset.values()].map((daily) => ({ ...daily, volume_shares: pgNumeric.toString(daily.volume_shares), volume_cash: pgNumeric.toString(daily.volume_cash) })),
    buybacks: [...buybackTallies.values()].map((tally) => ({ id: tally.id, shares: pgNumeric.toString(tally.shares), cash: pgNumeric.toString(tally.cash) })),
  };
}

function coded(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

/** Fills as every open tab hears about them: one event for a whole run, however many chunks it took. */
function newFillLanding() {
  return { fills: 0, grossCash: 0, buyCash: 0, trades: [], quotes: new Map(), marketStatus: null };
}

function addFillToLanding(landing, fill, row, status) {
  landing.fills += 1;
  landing.grossCash += fill.grossCash;
  if (fill.side === "buy") landing.buyCash += fill.grossCash;
  landing.trades.push({ id: row.id, ts: row.ts, ...fill.trade });
  if (landing.trades.length > LIVE_ORDER_LANDING_TRADES) landing.trades.shift();
  // Only each stock's latest quote matters to a board; the shares add up.
  const previous = landing.quotes.get(fill.quote.symbol);
  landing.quotes.set(fill.quote.symbol, { ...fill.quote, updated_at: row.ts, volume_shares: (previous?.volume_shares ?? 0) + fill.quantity });
  landing.marketStatus = {
    current_market_date: status?.current_market_date || null,
    last_settlement_market_date: status?.last_settlement_market_date || null,
    is_trading_open: Boolean(status?.is_trading_open),
  };
}

/**
 * Tells the site a run of fills landed: `trades` are the newest fills, in fill order (all of them when
 * `fills` says so), `quotes` each touched stock after its last fill and the shares it traded.
 */
function publishFillLanding(redis, landing) {
  if (!landing.fills) return;
  void publishMarketEvent(redis, {
    type: "market.trade_fills",
    fills: landing.fills,
    gross_cash: landing.grossCash,
    buy_cash: landing.buyCash,
    trades: landing.trades,
    quotes: [...landing.quotes.values()],
    market_status: landing.marketStatus,
    at: new Date().toISOString(),
  });
}

/** A chunk of due orders in one transaction. Throws if it can't: nothing has been written then. */
async function settleLiveOrderChunk(pool, dueOrders, { redis, landing }) {
  const client = await pool.connect();
  let plan;
  let written;
  let batch;
  let status;
  let locked;
  try {
    await client.query("BEGIN");
    await client.query(`SET LOCAL lock_timeout = '${LIVE_ORDER_CHUNK_LOCK_TIMEOUT_MS}ms'`);
    // Trading can close after the check in processDueLiveOrders; the orders wait for it to reopen.
    status = await marketState.getMarketStatusWithClient(client);
    if (status && !status.is_trading_open) {
      await client.query("ROLLBACK");
      return { batch_id: null, filled: 0, rejected: 0, skipped: "market_closed" };
    }
    locked = await liveOrderBatch.lockChunk(client, dueOrders.map((order) => order.id));
    if (!locked) {
      await client.query("ROLLBACK");
      return { batch_id: null, filled: 0, rejected: 0, skipped: "stocks_busy" };
    }
    plan = planLiveOrderChunk({ ...locked, status, now: new Date() });
    batch = await createLiveOrderBatch(client);
    written = await liveOrderBatch.writeChunk(client, plan, { batchId: batch.id, marketDate: status?.last_settlement_market_date || null });
    await completeLiveOrderBatch(client, {
      batchId: batch.id,
      attempted: dueOrders.length,
      filled: plan.fills.length,
      rejected: dueOrders.length - plan.fills.length,
    });
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  const refreshUserIdsByAsset = new Map();
  for (const fill of plan.fills) {
    const row = written.filledByOrder.get(fill.orderId);
    addFillToLanding(landing, fill, row, status);
    achievements.queueTradeFill(pool, { userId: fill.userId, fillId: row.id, filledAt: row.ts });
    const refreshUserIds = refreshUserIdsByAsset.get(fill.assetId) || new Set();
    refreshUserIds.add(fill.userId);
    refreshUserIdsByAsset.set(fill.assetId, refreshUserIds);
  }
  for (const order of written.rejected) {
    void publishMarketEvent(redis, {
      type: "market.live_order_rejected",
      order,
      reason: order.rejection_reason,
      batch_id: batch.id,
      at: new Date().toISOString(),
    });
  }
  for (const [assetId, userIds] of refreshUserIdsByAsset.entries()) {
    netWorth.queueLeaderboardRefresh(pool, assetId, { extraUserIds: Array.from(userIds) });
  }
  return { batch_id: batch.id, filled: plan.fills.length, rejected: dueOrders.length - plan.fills.length };
}

/**
 * The slow path: each order in its own transaction, four stocks at a time. For a chunk that couldn't
 * settle in one go (a deadlock, a row someone else is holding), so one bad row costs its own orders
 * and not everyone's.
 */
async function fillLiveOrdersRowByRow(pool, dueOrders, { redis }) {
  const batch = await createLiveOrderBatch(pool);
  let filled = 0;
  let rejected = 0;
  let fatalError = null;
  const groupedByAsset = new Map();
  const refreshUserIdsByAsset = new Map();

  for (const order of dueOrders) {
    const group = groupedByAsset.get(order.asset_id) || [];
    group.push(order);
    groupedByAsset.set(order.asset_id, group);
  }

  await runWithConcurrency(Array.from(groupedByAsset.entries()), LIVE_ORDER_WORKER_CONCURRENCY, async ([, orders]) => {
    for (const order of orders) {
      try {
        await executeOrder(pool, {
          existingOrderId: order.id,
          liveOrderBatchId: batch.id,
          redis,
          refreshDerivedState: false,
        });
        filled += 1;
        const refreshUserIds = refreshUserIdsByAsset.get(order.asset_id) || new Set();
        refreshUserIds.add(order.user_id);
        refreshUserIdsByAsset.set(order.asset_id, refreshUserIds);
      } catch (error) {
        const reason = isLiveOrderRejectionCode(error?.code) ? error.code : "execution_failed";
        try {
          const rejectedOrder = await rejectLiveOrder(pool, { orderId: order.id, reason, liveOrderBatchId: batch.id });
          const orderSnapshot = rejectedOrder ? await getOrderAssetSnapshot(pool, order.id) : null;
          if (orderSnapshot) {
            void publishMarketEvent(redis, {
              type: "market.live_order_rejected",
              order: orderSnapshot,
              reason,
              batch_id: batch.id,
              at: new Date().toISOString(),
            });
          }
          rejected += 1;
        } catch (rejectError) {
          fatalError = fatalError || String(rejectError?.message || rejectError);
        }
        if (!isLiveOrderRejectionCode(error?.code)) {
          fatalError = fatalError || String(error?.message || error);
        }
      }
    }
  });

  await completeLiveOrderBatch(pool, {
    batchId: batch.id,
    attempted: dueOrders.length,
    filled,
    rejected,
    errorText: fatalError,
  });

  for (const [assetId, userIds] of refreshUserIdsByAsset.entries()) {
    netWorth.queueLeaderboardRefresh(pool, assetId, { extraUserIds: Array.from(userIds) });
  }

  return { batch_id: batch.id, filled, rejected, row_by_row: true, error: fatalError };
}

/**
 * Fills up to `limit` due orders. `more` says there may be further orders due right now. Pass a
 * `landing` to announce the fills together with other chunks' (publishFillLanding); without one this
 * chunk announces its own.
 */
async function processDueLiveOrders(pool, { now = new Date(), limit = LIVE_ORDER_BATCH_LIMIT, redis = null, landing = null } = {}) {
  // While trading is closed (settlement, or halted by an admin) queued orders wait for the next
  // batch after it reopens instead of being rejected.
  const marketStatus = await marketState.getMarketStatus(pool);
  if (marketStatus && !marketStatus.is_trading_open) {
    return { batch_id: null, attempted: 0, filled: 0, rejected: 0, skipped: "market_closed" };
  }
  const dueOrders = await listDueLiveOrders(pool, { now, limit });
  if (dueOrders.length === 0) {
    return { batch_id: null, attempted: 0, filled: 0, rejected: 0 };
  }

  const ownLanding = landing || newFillLanding();
  // The fills' achievement checks wait for the batch: the orders get the pool, and each player is
  // checked once afterwards with all of their fills.
  const releaseAchievementChecks = achievements.holdTradeFills();
  let result;
  try {
    result = await settleLiveOrderChunk(pool, dueOrders, { redis, landing: ownLanding });
  } catch (error) {
    console.error("live order chunk fell back to row-by-row:", String(error?.code || ""), String(error?.message || error));
    result = await fillLiveOrdersRowByRow(pool, dueOrders, { redis });
  } finally {
    releaseAchievementChecks();
  }
  if (!landing) publishFillLanding(redis, ownLanding);

  if (result.skipped) return { ...result, attempted: 0 };
  return { ...result, attempted: dueOrders.length, more: dueOrders.length >= limit && !result.error };
}

// The caches the Activity page's queue panel reads (routes/market.js), so it isn't told about orders
// that just filled.
const LIVE_ORDER_QUEUE_CACHE_KEYS = ["market:live-orders:*:200", "market:live-flow:*"];

/** The scheduler's run: every order due right now, chunk after chunk, announced together at the end. */
async function drainDueLiveOrders(pool, { redis = null, logger = console } = {}) {
  const landing = newFillLanding();
  let attempted = 0;
  // Each player's achievements are checked once, after the whole run.
  const releaseAchievementChecks = achievements.holdTradeFills();
  try {
    for (;;) {
      const result = await processDueLiveOrders(pool, { redis, landing });
      attempted += result.attempted;
      if (result.attempted > 0) logger.info?.("market live order batch processed", result);
      if (!result.more) return { attempted };
    }
  } finally {
    releaseAchievementChecks();
    if (attempted > 0) {
      await invalidateMarketAssetsCache(redis);
      await invalidateCachedJson(redis, LIVE_ORDER_QUEUE_CACHE_KEYS);
    }
    publishFillLanding(redis, landing);
  }
}

async function acquireLiveOrderSchedulerLock(client) {
  const { rows } = await client.query("SELECT pg_try_advisory_lock($1) AS locked", [LIVE_ORDER_SCHEDULER_LOCK_KEY]);
  return Boolean(rows[0]?.locked);
}

async function releaseLiveOrderSchedulerLock(client) {
  try {
    await client.query("SELECT pg_advisory_unlock($1)", [LIVE_ORDER_SCHEDULER_LOCK_KEY]);
  } catch {}
}

function startLiveOrderScheduler(pool, logger = console, redis = null) {
  const enabled = (process.env.MARKET_LIVE_ORDER_SCHEDULER_ENABLED || "true").toLowerCase() !== "false";
  const intervalMs = Math.max(
    500,
    Number(process.env.MARKET_LIVE_ORDER_SCHEDULER_INTERVAL_MS || DEFAULT_LIVE_ORDER_SCHEDULER_INTERVAL_MS)
  );
  const heartbeat = schedulerHealth.startSchedulerHeartbeat(redis, "live-orders", { enabled, intervalMs }, logger);
  if (!enabled) return () => heartbeat.stop();
  let running = false;

  async function tick() {
    if (!enabled || running) return;
    running = true;
    heartbeat.update("running");
    let tickError = null;
    let lockClient = null;
    try {
      // Inside the try: a pool timeout here used to be an unhandled rejection (a crashed pod) and
      // left `running` stuck on.
      lockClient = await pool.connect();
      const locked = await acquireLiveOrderSchedulerLock(lockClient);
      if (!locked) return;
      await drainDueLiveOrders(pool, { redis, logger });
    } catch (error) {
      tickError = error;
      heartbeat.update("error", error);
      logger.error?.("market live order scheduler failed", error);
    } finally {
      if (lockClient) {
        await releaseLiveOrderSchedulerLock(lockClient).catch(() => {});
        lockClient.release();
      }
      running = false;
      heartbeat.update(tickError ? "error" : "idle", tickError);
    }
  }

  void tick();
  const timer = setInterval(() => {
    void tick();
  }, intervalMs);

  return () => { clearInterval(timer); heartbeat.stop(); };
}

async function getPortfolioSummary(pool, userId) {
  // Read-only, so it takes no row locks: this runs on every page that shows your cash, and used to
  // lock your cash row and queue behind your own fills. One statement is one snapshot, so cash and
  // holdings are from the same moment, in one round trip (it was a read-only transaction: four).
  // Not cached: the site reads it again right after anything that moves your cash.
  const { rows } = await pool.query(
    `
    SELECT
      c.user_id AS cash_user_id,
      c.cash_balance,
      c.held_cash,
      c.credit_balance,
      h.asset_id,
      a.symbol,
      a.display_name,
      h.quantity,
      h.avg_cost_basis,
      a.current_mid_price,
      (h.quantity * COALESCE(a.current_mid_price, 0)) AS market_value,
      (h.quantity * (COALESCE(a.current_mid_price, 0) - h.avg_cost_basis)) AS unrealized_pnl,
      -- In a buyback: how many of these shares can still get the offer (not the ones bought after its cutoff).
      CASE WHEN bb.id IS NULL THEN NULL ELSE GREATEST(h.quantity - COALESCE(late.late_shares, 0), 0) END AS buyback_offer_shares
    FROM (SELECT $1::bigint AS user_id) me
    LEFT JOIN market.portfolio_cash_balances c ON c.user_id = me.user_id
    LEFT JOIN (
      market.portfolio_holdings h
      JOIN market.market_assets a ON a.id = h.asset_id
      LEFT JOIN market.asset_buybacks bb ON bb.asset_id = a.id AND bb.status = 'active' AND a.trading_state = 'buyback'
      LEFT JOIN market.asset_buyback_late_shares late ON late.buyback_id = bb.id AND late.user_id = h.user_id
    ) ON h.user_id = me.user_id
    ORDER BY a.symbol ASC
  `,
    [userId]
  );
  let cashAccount = rows[0]?.cash_user_id
    ? { user_id: rows[0].cash_user_id, cash_balance: rows[0].cash_balance, held_cash: rows[0].held_cash, credit_balance: rows[0].credit_balance }
    : null;
  // No account yet (a player who has never looked or traded): open it now, once.
  if (!cashAccount) cashAccount = await openUserCashAccount(pool, userId);

  const held = rows.filter((row) => row.asset_id !== null);
  // The market package: how many of each holding's shares a sale would pay the fee on right now, and
  // when the last of them stops paying it. Absent while it's off (every trade pays the fee then).
  const now = new Date();
  const recentFills = marketPackage.isOn() && held.length ? await marketPackage.loadRecentFills(pool, held.map((row) => [userId, row.asset_id]), now) : null;
  const holdings = held.map((row) => {
    const lots = recentFills ? marketPackage.recentLots(recentFills.get(`${Number(userId)}:${Number(row.asset_id)}`), now) : null;
    return {
      asset_id: row.asset_id,
      symbol: row.symbol,
      display_name: row.display_name,
      quantity: row.quantity,
      avg_cost_basis: row.avg_cost_basis,
      current_mid_price: row.current_mid_price,
      market_value: row.market_value,
      unrealized_pnl: row.unrealized_pnl,
      buyback_offer_shares: row.buyback_offer_shares === null ? null : toNumber(row.buyback_offer_shares, 0),
      ...(lots ? { fee_shares: marketPackage.recentShares(lots, toNumber(row.quantity, 0)), fee_free_at: marketPackage.feeFreeAt(lots, toNumber(row.quantity, 0)) } : {}),
    };
  });
  const totalMarketValue = holdings.reduce((sum, row) => sum + toNumber(row.market_value, 0), 0);
  const totalUnrealizedPnl = holdings.reduce((sum, row) => sum + toNumber(row.unrealized_pnl, 0), 0);

  const creditBalance = toNumber(cashAccount.credit_balance, 0);
  return {
    cash_balance: toNumber(cashAccount.cash_balance, 0),
    // Set aside for queued buys (and IPO subscriptions): not spendable, still yours (it counts
    // toward net worth).
    held_cash: toNumber(cashAccount.held_cash, 0),
    // What a queued buy holds over its estimated cost, so tickets can say what's left after one.
    order_hold_margin: LIVE_ORDER_HOLD_MARGIN,
    credit_balance: creditBalance,
    total_market_value: totalMarketValue,
    total_unrealized_pnl: totalUnrealizedPnl,
    total_equity:
      toNumber(cashAccount.cash_balance, 0) +
      toNumber(cashAccount.held_cash, 0) +
      (economy.SETTINGS.netWorth === "cash_and_credit" ? creditBalance : 0) +
      totalMarketValue,
    // The Credit rules in force (some are still open: see services/economy.js), and who pays the
    // trading fee (every trade, or only sales of shares bought in the last day: marketPackage.js).
    economy: { ...economy.publicSettings(), ...marketPackage.publicFeeRule(getTradingFeeRate()) },
    holdings,
  };
}

async function getPortfolioLedger(pool, userId, { limit = 100 } = {}) {
  const { rows } = await pool.query(
    `
    SELECT
      l.id,
      l.user_id,
      l.asset_id,
      a.symbol,
      a.display_name,
      l.entry_type,
      l.quantity_delta,
      l.cash_delta,
      l.reference_type,
      l.reference_id,
      l.created_at
    FROM market.ledger_entries l
    LEFT JOIN market.market_assets a ON a.id = l.asset_id
    WHERE l.user_id = $1
    ORDER BY l.created_at DESC, l.id DESC
    LIMIT $2
  `,
    [userId, limit]
  );
  return rows;
}

async function getPortfolioOrders(pool, userId, { limit = 100 } = {}) {
  const { rows } = await pool.query(
    `
    SELECT
      o.id,
      o.asset_id,
      a.symbol,
      a.display_name,
      o.side,
      o.order_type,
      o.requested_quantity,
      o.filled_quantity,
      o.status,
      o.quote_bid_at_submit,
      o.quote_ask_at_submit,
      o.rejection_reason,
      o.execute_after,
      o.live_order_batch_id,
      o.submitted_market_date,
      o.submitted_interval_key,
      o.held_cash,
      o.requested_at,
      o.updated_at,
      f.fill_id,
      f.fill_ts,
      f.fill_price,
      f.fill_gross_cash,
      f.fill_fee_cash
    -- The newest orders first, then their fills (only for filled ones, and only fills after the
    -- order was placed, so the lookup stays inside recent chunks of the fills table).
    FROM (
      SELECT * FROM market.trade_orders WHERE user_id = $1 ORDER BY requested_at DESC, id DESC LIMIT $2
    ) o
    JOIN market.market_assets a ON a.id = o.asset_id
    -- The fill, so a client that missed the live market.trade_fill event can still show it.
    LEFT JOIN LATERAL (
      SELECT MAX(tf.id) AS fill_id, MAX(tf.ts) AS fill_ts,
             SUM(tf.price * tf.quantity) / NULLIF(SUM(tf.quantity), 0) AS fill_price,
             SUM(tf.gross_cash) AS fill_gross_cash, SUM(tf.fee_cash) AS fill_fee_cash
      FROM market.trade_fills tf WHERE o.status = 'filled' AND tf.order_id = o.id AND tf.ts >= o.requested_at
    ) f ON true
    ORDER BY o.requested_at DESC, o.id DESC
  `,
    [userId, limit]
  );
  return rows;
}

async function getLiveOrderAdminHealth(pool, { batchLimit = 10, redis = null } = {}) {
  const safeLimit = Math.min(50, Math.max(1, Number.parseInt(String(batchLimit || 10), 10) || 10));
  const [healthResult, batchesResult] = await Promise.all([
    pool.query(
      `
      SELECT
        MIN(execute_after) FILTER (WHERE status = 'pending' AND order_type = 'live_market') AS next_execute_after,
        MIN(requested_at) FILTER (WHERE status = 'pending' AND order_type = 'live_market') AS oldest_pending_at,
        COUNT(*) FILTER (WHERE status = 'pending' AND order_type = 'live_market')::INTEGER AS pending_count,
        COUNT(*) FILTER (
          WHERE status = 'pending'
            AND order_type = 'live_market'
            AND execute_after <= now()
        )::INTEGER AS due_pending_count,
        COUNT(*) FILTER (
          WHERE status = 'pending'
            AND order_type = 'live_market'
            AND execute_after < now() - interval '10 minutes'
        )::INTEGER AS overdue_pending_count,
        COUNT(*) FILTER (
          WHERE status = 'rejected'
            AND order_type = 'live_market'
            AND updated_at >= now() - interval '24 hours'
        )::INTEGER AS rejected_24h_count,
        COUNT(*) FILTER (
          WHERE status = 'filled'
            AND order_type = 'live_market'
            AND updated_at >= now() - interval '24 hours'
        )::INTEGER AS filled_24h_count
      FROM market.trade_orders
    `
    ),
    pool.query(
      `
      SELECT
        id,
        status,
        started_at,
        completed_at,
        orders_attempted,
        orders_filled,
        orders_rejected,
        error_text,
        created_at
      FROM market.live_order_batches
      ORDER BY started_at DESC, id DESC
      LIMIT $1
    `,
      [safeLimit]
    ),
  ]);

  return {
    generated_at: new Date().toISOString(),
    ...await schedulerHealth.getSchedulerHealth(redis, "live-orders"),
    share_limit_per_tick: null,
    share_limit_per_interval: LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL,
    batch_limit: LIVE_ORDER_BATCH_LIMIT,
    worker_concurrency: LIVE_ORDER_WORKER_CONCURRENCY,
    health: healthResult.rows[0] || {},
    recent_batches: batchesResult.rows,
  };
}

module.exports = {
  executeOrder,
  submitLiveOrder,
  getLiveOrderAllowance,
  cancelLiveOrder,
  processDueLiveOrders,
  drainDueLiveOrders,
  startLiveOrderScheduler,
  acquireLiveOrderSchedulerLock,
  releaseLiveOrderSchedulerLock,
  getLiveOrderAdminHealth,
  getStarterCash,
  oneShareCost,
  getPortfolioSummary,
  getPortfolioLedger,
  getPortfolioOrders,
  getTradingFeeRate,
  // Gives back what a queued order held, for code that cancels orders itself (altEnforcement.js).
  releaseOrderHold,
  /** The price-impact settings in force (env or defaults), for the admin market simulator. */
  IMPACT_SETTINGS: Object.freeze({
    transientWeight: TRANSIENT_IMPACT_WEIGHT,
    persistentWeight: PERSISTENT_IMPACT_WEIGHT,
    slippageWeight: EXECUTION_SLIPPAGE_WEIGHT,
    liveOrderShareLimitPerInterval: LIVE_ORDER_SHARE_LIMIT_PER_INTERVAL,
  }),
  _test: {
    clockLiveOrderInterval,
    resolveLiveOrderInterval,
    nextLiveOrderWindowAt,
    newFillLanding,
    publishFillLanding,
    settleLiveOrderChunk,
    // The pricing formulas, which the market simulator's engine mirrors (test/market-sim.test.js).
    computeQuotes,
    computeExecutionPrice,
    applyTradeShock,
    computeLiveMidPrice,
    startingQuote,
  },
};
