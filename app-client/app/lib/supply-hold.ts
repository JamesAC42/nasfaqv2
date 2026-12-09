import type { MarketAsset } from "@/app/lib/types";

export type SupplyNow = {
  /** What a buy placed now can take (null when the API didn't say). */
  forSale: number | null;
  soldOut: boolean;
  /** Shares players sold since the last tick, for sale again at `backAt`. */
  heldBack: number;
  /** When they come back (ms), or null when nothing is held. */
  backAt: number | null;
};

/**
 * A stock's supply as of `now` (ms). Shares players sell aren't for sale again until the next tick (the
 * supply-hold flag): the API says how many (held_back) and when (held_back_until). Once that tick has
 * passed they count as for sale here too, before the next fill or refresh says so. With the flag off
 * the API sends no held shares, so this is just the stock's own numbers.
 */
export function supplyNow(asset: MarketAsset, now: number): SupplyNow {
  const forSale = asset.shares_for_sale ?? null;
  const heldBack = Math.max(0, asset.held_back ?? 0);
  const backAt = asset.held_back_until ? Date.parse(asset.held_back_until) : NaN;
  const frozen = asset.trading_state === "buyback";
  if (heldBack > 0 && Number.isFinite(backAt)) {
    if (backAt > now) return { forSale, soldOut: Boolean(asset.sold_out), heldBack, backAt };
    // Back on sale: an order placed from the tick on can take them.
    const released = (forSale ?? 0) + heldBack;
    return { forSale: released, soldOut: !frozen && released <= 0, heldBack: 0, backAt: null };
  }
  return { forSale, soldOut: Boolean(asset.sold_out), heldBack: 0, backAt: null };
}

/** The stock with held-back shares whose tick has passed counted as for sale (the store does this at each tick). */
export function releaseHeldBack(asset: MarketAsset, now: number): MarketAsset {
  if (!(asset.held_back && asset.held_back > 0) || !asset.held_back_until) return asset;
  const live = supplyNow(asset, now);
  if (live.heldBack > 0) return asset;
  return { ...asset, shares_for_sale: live.forSale, sold_out: live.soldOut, held_back: 0, held_back_until: null };
}
