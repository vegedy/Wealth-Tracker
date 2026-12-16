/**
 * Run with node --import tsx script/benchmark-timeseries.ts.
 * One area, one holding, one quote per day, excluding database and network.
 * Local median in ms per call (Node 24.24.0, nine batches, issue #23):
 *
 * Days       500      1000      2000     Ratios for each doubling
 * 1a74389   44.149   180.503   696.611   4.09x / 3.86x
 * Indexed    0.310     0.612     1.285   1.98x / 2.10x
 *
 * For the old signature, pass area and [holding] as the first two arguments.
 */
import { performance } from "node:perf_hooks";
import { computeAreaTimeSeries, generateDateRange } from "../server/timeseries";
import type { Area, Asset, Holding, PricePoint } from "../shared/schema";

const area = { id: 1, name: "Depot" } as Area;
const asset = { id: 1, sourceType: "custom_manual" } as Asset;
const holding = { id: 1, areaId: 1, assetId: 1, quantity: 1 } as Holding;
const assets = new Map([[asset.id, asset]]);
const holdings = new Map([[area.id, [holding]]]);
const entries = new Map();
const dates = generateDateRange("2020-01-01", "2025-12-31");

console.log("Node", process.version);
let previous = 0;
for (const days of [500, 1000, 2000]) {
  const range = dates.slice(0, days);
  const points = range.map((date, i) => ({
    timestamp: date + "T12:00:00Z", pricePerUnit: 100 + i,
  } as PricePoint));
  const prices = new Map([[asset.id, points]]);
  const run = () => computeAreaTimeSeries([area], holdings, assets, prices, entries, range);

  // Batch fast runs to reduce timer noise. Each invocation starts with cold price data.
  run();
  const start = performance.now();
  run();
  const batch = Math.max(1, Math.ceil(30 / (performance.now() - start)));
  const samples = Array.from({ length: 9 }, () => {
    const t = performance.now();
    for (let i = 0; i < batch; i++) run();
    return (performance.now() - t) / batch;
  });
  const median = samples.sort((a, b) => a - b)[4];
  console.log(days, "days", median.toFixed(3), "ms", previous ? (median / previous).toFixed(2) + "x" : "");
  previous = median;
}
