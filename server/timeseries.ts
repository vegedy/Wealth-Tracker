/**
 * Time Series Calculation Service
 *
 * Responsible for:
 * 1. Piecewise linear interpolation of asset prices
 * 2. Merging uneven time grids to a daily resolution
 * 3. Aggregating area totals and overall totals in EUR
 * 4. Calculating percentage distributions
 * 5. Respecting holding entry validity periods (validFrom / validTo)
 *
 * INTERPOLATION LOGIC:
 * - For cash assets (source_type = "cash"): price is always 1.00 EUR/unit, no interpolation needed.
 * - For assets with multiple price points: linear interpolation between known points.
 *   Given two adjacent points (t1, p1) and (t2, p2), the price at time t is:
 *     p(t) = p1 + (p2 - p1) * (t - t1) / (t2 - t1)
 * - For assets with a single price point: that value is used as a constant.
 * - For timestamps before the first known point: the first known price is used (flat extrapolation).
 * - For timestamps after the last known point: the last known price is used (flat extrapolation).
 *
 * HOLDING ENTRY VALIDITY:
 * - Each HoldingEntry has a validFrom (YYYY-MM-DD) and optional validTo (YYYY-MM-DD).
 * - An entry only contributes to the portfolio value on dates where:
 *     date >= validFrom AND (validTo is null OR date <= validTo)
 * - Quantity is NOT interpolated — it's a step function (exact value for the period).
 *
 * All values are in EUR.
 */

import { isEntryActiveOnDate } from "../shared/holding-entry";
import type { Area, Asset, Holding, HoldingEntry, PricePoint } from "../shared/schema";

export { isEntryActiveOnDate };

export interface TimeSeriesPoint {
  date: string; // YYYY-MM-DD
  value: number; // EUR
}

export interface AreaTimeSeries {
  areaId: number;
  areaName: string;
  series: TimeSeriesPoint[];
}

export interface AssetDistribution {
  assetId: number;
  assetName: string;
  value: number; // EUR
  percent: number;
}

export interface AreaDistribution {
  areaId: number;
  areaName: string;
  value: number; // EUR
  percent: number;
}

/**
 * Backward-compat: check if a legacy Holding (without entries) is active on a date.
 */
export function isHoldingActiveOnDate(holding: Holding, date: string): boolean {
  if (holding.validFrom && holding.validFrom !== "") {
    if (date < holding.validFrom) return false;
  }
  if (holding.validTo && holding.validTo !== "") {
    if (date > holding.validTo) return false;
  }
  return true;
}

type Price = { time: number; value: number };

function interpolatePrice(target: number, prices: Price[]): number {
  if (!prices.length) return 0;
  let left = 0;
  let right = prices.length - 1;
  if (target <= prices[left].time) return prices[left].value;
  if (!Number.isFinite(target) || target >= prices[right].time) return prices[right].value;

  // Find the first point at or after noon UTC, even for duplicate timestamps.
  while (right - left > 1) {
    const mid = Math.floor((left + right) / 2);
    if (prices[mid].time < target) left = mid;
    else right = mid;
  }
  const a = prices[left];
  const b = prices[right];
  if (target === b.time) return b.value;
  const ratio = (target - a.time) / (b.time - a.time);
  return a.value + (b.value - a.value) * ratio;
}

/** Parse active assets once per calculation and share only the current day's prices. */
function pricesOn(
  date: string,
  pricePointsMap: Map<number, PricePoint[]>,
  histories = new Map<number, Price[]>()
) {
  const target = Date.parse(date + "T12:00:00Z");
  const daily = new Map<number, number>();
  return (asset: Asset) => {
    if (asset.sourceType === "cash") return 1;
    const cached = daily.get(asset.id);
    if (cached !== undefined) return cached;

    let prices = histories.get(asset.id);
    if (!prices) {
      // SQLite orders text. ISO timestamps with different offsets can sort out of order.
      prices = (pricePointsMap.get(asset.id) ?? [])
        .map(p => ({ time: Date.parse(p.timestamp), value: p.pricePerUnit }))
        .filter(p => Number.isFinite(p.time))
        .sort((a, b) => a.time - b.time);
      histories.set(asset.id, prices);
    }
    const price = interpolatePrice(target, prices);
    daily.set(asset.id, price);
    return price;
  };
}

/**
 * Generate an array of date strings (YYYY-MM-DD) between from and to (inclusive).
 */
export function generateDateRange(from: string, to: string): string[] {
  const dates: string[] = [];
  const start = new Date(from + "T00:00:00Z");
  const end = new Date(to + "T00:00:00Z");
  const d = new Date(start);
  while (d <= end) {
    dates.push(d.toISOString().slice(0, 10));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return dates;
}

/**
 * Get the effective quantity of a holding on a given date by checking its entries.
 * Returns 0 if no entry covers the date.
 */
export function getQuantityOnDate(
  entries: HoldingEntry[],
  date: string
): number {
  let qty = 0;
  for (const entry of entries) {
    if (isEntryActiveOnDate(entry, date)) {
      qty += entry.quantity;
    }
  }
  return qty;
}

/** Process all areas together so holdings of the same asset share one daily price. */
export function computeAreaTimeSeries(
  areas: Area[],
  holdingsMap: Map<number, Holding[]>,
  assetsMap: Map<number, Asset>,
  pricePointsMap: Map<number, PricePoint[]>,
  entriesMap: Map<number, HoldingEntry[]>,
  dateRange: string[]
): AreaTimeSeries[] {
  const results: AreaTimeSeries[] = areas.map(area => ({
    areaId: area.id, areaName: area.name, series: [],
  }));
  const histories = new Map<number, Price[]>();
  for (const date of dateRange) {
    const priceOf = pricesOn(date, pricePointsMap, histories);
    for (const area of results) {
      let totalValue = 0;
      for (const h of holdingsMap.get(area.areaId) ?? []) {
        const asset = assetsMap.get(h.assetId);
        if (!asset) continue;
        const entries = entriesMap.get(h.id);
        const quantity = entries?.length
          ? getQuantityOnDate(entries, date)
          : isHoldingActiveOnDate(h, date) ? h.quantity : 0;
        if (quantity !== 0) totalValue += quantity * priceOf(asset);
      }
      area.series.push({ date, value: Math.round(totalValue * 100) / 100 });
    }
  }
  return results;
}

/**
 * Compute total portfolio time series across all areas.
 */
export function computeTotalTimeSeries(
  areaSeries: AreaTimeSeries[]
): TimeSeriesPoint[] {
  if (areaSeries.length === 0) return [];
  const dateMap = new Map<string, number>();
  for (const as of areaSeries) {
    for (const pt of as.series) {
      dateMap.set(pt.date, (dateMap.get(pt.date) || 0) + pt.value);
    }
  }
  return Array.from(dateMap.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([date, value]) => ({ date, value: Math.round(value * 100) / 100 }));
}

/**
 * Compute percentage distribution of areas at a given date.
 */
export function computeAreaDistribution(
  areas: Area[],
  holdingsMap: Map<number, Holding[]>,
  assetsMap: Map<number, Asset>,
  pricePointsMap: Map<number, PricePoint[]>,
  entriesMap: Map<number, HoldingEntry[]>,
  date: string
): AreaDistribution[] {
  const results: AreaDistribution[] = [];
  const priceOf = pricesOn(date, pricePointsMap);
  let total = 0;

  for (const area of areas) {
    const holdingsInArea = holdingsMap.get(area.id) || [];
    let areaValue = 0;
    for (const h of holdingsInArea) {
      const asset = assetsMap.get(h.assetId);
      if (!asset) continue;
      const entries = entriesMap.get(h.id) || [];

      let quantity: number;
      if (entries.length > 0) {
        quantity = getQuantityOnDate(entries, date);
      } else {
        if (!isHoldingActiveOnDate(h, date)) continue;
        quantity = h.quantity;
      }
      if (quantity === 0) continue;
      const pricePerUnit = priceOf(asset);
      areaValue += quantity * pricePerUnit;
    }
    results.push({ areaId: area.id, areaName: area.name, value: Math.round(areaValue * 100) / 100, percent: 0 });
    total += areaValue;
  }

  for (const r of results) {
    r.percent = total > 0 ? Math.round((r.value / total) * 10000) / 100 : 0;
  }

  return results;
}

export interface CategoryDistribution {
  category: string;
  categoryLabel: string;
  value: number;
  percent: number;
}

/**
 * Compute percentage distribution of asset categories across all holdings at a given date.
 */
export function computeCategoryDistribution(
  holdings: Holding[],
  assetsMap: Map<number, Asset>,
  pricePointsMap: Map<number, PricePoint[]>,
  entriesMap: Map<number, HoldingEntry[]>,
  date: string
): CategoryDistribution[] {
  const CATEGORY_LABELS: Record<string, string> = {
    stock:  "Aktien",
    etf:    "ETFs",
    crypto: "Krypto",
    metal:  "Edelmetalle",
    cash:   "Cash",
    custom: "Sonstiges",
  };

  const categoryTotals = new Map<string, number>();
  const priceOf = pricesOn(date, pricePointsMap);
  let total = 0;

  for (const h of holdings) {
    const asset = assetsMap.get(h.assetId);
    if (!asset) continue;
    const entries = entriesMap.get(h.id) || [];

    let quantity: number;
    if (entries.length > 0) {
      quantity = getQuantityOnDate(entries, date);
    } else {
      if (!isHoldingActiveOnDate(h, date)) continue;
      quantity = h.quantity;
    }
    if (quantity === 0) continue;

    const pricePerUnit = priceOf(asset);
    const value = quantity * pricePerUnit;
    const cat = asset.category || "custom";
    categoryTotals.set(cat, (categoryTotals.get(cat) || 0) + value);
    total += value;
  }

  // Build result in a fixed display order
  const ORDER = ["stock", "etf", "crypto", "metal", "cash", "custom"];
  const results: CategoryDistribution[] = [];
  for (const cat of ORDER) {
    const value = categoryTotals.get(cat);
    if (!value || value <= 0) continue;
    results.push({
      category: cat,
      categoryLabel: CATEGORY_LABELS[cat] ?? cat,
      value: Math.round(value * 100) / 100,
      percent: total > 0 ? Math.round((value / total) * 10000) / 100 : 0,
    });
  }
  return results;
}

/**
 * Compute percentage distribution of assets within one area at a given date.
 */
export function computeAssetDistributionInArea(
  holdingsInArea: Holding[],
  assetsMap: Map<number, Asset>,
  pricePointsMap: Map<number, PricePoint[]>,
  entriesMap: Map<number, HoldingEntry[]>,
  date: string
): AssetDistribution[] {
  const results: AssetDistribution[] = [];
  const priceOf = pricesOn(date, pricePointsMap);
  let total = 0;

  for (const h of holdingsInArea) {
    const asset = assetsMap.get(h.assetId);
    if (!asset) continue;
    const entries = entriesMap.get(h.id) || [];

    let quantity: number;
    if (entries.length > 0) {
      quantity = getQuantityOnDate(entries, date);
    } else {
      if (!isHoldingActiveOnDate(h, date)) continue;
      quantity = h.quantity;
    }
    if (quantity === 0) continue;
    const pricePerUnit = priceOf(asset);
    const value = quantity * pricePerUnit;
    results.push({ assetId: h.assetId, assetName: asset.name, value: Math.round(value * 100) / 100, percent: 0 });
    total += value;
  }

  for (const r of results) {
    r.percent = total > 0 ? Math.round((r.value / total) * 10000) / 100 : 0;
  }

  return results;
}
