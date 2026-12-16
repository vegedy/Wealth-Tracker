import assert from "node:assert/strict";
import { test } from "node:test";
import type { Area, Asset, Holding, HoldingEntry, PricePoint } from "../shared/schema";
import {
  computeAreaDistribution, computeAreaTimeSeries, computeAssetDistributionInArea,
  computeCategoryDistribution, computeTotalTimeSeries, generateDateRange,
} from "./timeseries";

const area = { id: 1, name: "Depot" } as Area;
const asset = { id: 1, sourceType: "custom_manual", category: "stock", name: "ABC" } as Asset;
const holding = { id: 1, assetId: 1, areaId: 1, quantity: 1 } as Holding;
const dates = generateDateRange("2025-01-01", "2025-01-07");

function point(timestamp: string, pricePerUnit: number) {
  return { assetId: 1, timestamp, pricePerUnit } as PricePoint;
}

function values(points: PricePoint[], sourceType = asset.sourceType) {
  const [result] = computeAreaTimeSeries(
    [area], new Map([[1, [holding]]]), new Map([[1, { ...asset, sourceType }]]),
    new Map([[1, points]]), new Map(), dates
  );
  return result.series.map(p => p.value);
}

test("daily prices match exact quotes, linear segments and flat ends", () => {
  const points = [
    point("2025-01-02T12:00:00Z", 10),
    point("2025-01-04T12:00:00Z", 30),
    point("2025-01-06T12:00:00Z", 0),
  ];
  assert.deepEqual(values(points), [10, 10, 20, 30, 15, 0, 0]);
  assert.deepEqual(values([points[1]]), dates.map(() => 30));
  assert.deepEqual(values([]), dates.map(() => 0));
  assert.deepEqual(values(points, "cash"), dates.map(() => 1));
  assert.deepEqual(values([], "cash"), dates.map(() => 1));
});

test("interpolation uses noon UTC even when ISO text order differs from time order", () => {
  const points = [
    point("2025-01-02T11:00:00-03:00", 40), // 14:00 UTC
    point("2025-01-02T12:00:00+01:00", 10), // 11:00 UTC
  ];
  assert.deepEqual(values(points), [10, 20, 40, 40, 40, 40, 40]);
  assert.equal(points[0].pricePerUnit, 40);
});

test("duplicate inner timestamps keep the first exact quote and last outgoing quote", () => {
  assert.deepEqual(values([
    point("2025-01-01T12:00:00Z", 10),
    point("2025-01-03T12:00:00Z", 20),
    point("2025-01-03T12:00:00Z", 50),
    point("2025-01-05T12:00:00Z", 70),
  ]), [10, 15, 20, 60, 70, 70, 70]);
});

test("areas share a parsed history while quantities and daily prices stay independent", () => {
  const areas = [area, { ...area, id: 2, name: "Depot B" }];
  const other = { ...holding, id: 2, areaId: 2, quantity: 3 };
  const holdings = new Map([[1, [holding]], [2, [other]]]);
  const assets = new Map([[1, asset]]);
  const entries = new Map([[1, [
    { holdingId: 1, validFrom: dates[1], validTo: dates[1], quantity: 2 } as HoldingEntry,
  ]]]);
  let reads = 0;
  const first = {
    ...point(dates[0] + "T12:00:00Z", 10),
    get timestamp() { reads++; return dates[0] + "T12:00:00Z"; },
  };
  const prices = new Map([[1, [first, point(dates[2] + "T12:00:00Z", 30)]]]);
  const series = computeAreaTimeSeries(areas, holdings, assets, prices, entries, dates.slice(0, 3));
  assert.equal(reads, 1);
  assert.deepEqual(series.map(a => a.series.map(p => p.value)), [[0, 40, 0], [30, 60, 90]]);
  assert.deepEqual(computeTotalTimeSeries(series).map(p => p.value), [30, 100, 90]);

  const args = [assets, prices, entries, dates[1]] as const;
  assert.deepEqual(computeAreaDistribution(areas, holdings, ...args).map(a => a.value), [40, 60]);
  assert.equal(computeCategoryDistribution([holding, other], ...args)[0].value, 100);
  assert.equal(computeAssetDistributionInArea([holding], ...args)[0].value, 40);

  first.pricePerUnit = 20;
  assert.equal(computeAreaTimeSeries(areas, holdings, assets, prices, entries, [dates[0]])[1].series[0].value, 60);
});
