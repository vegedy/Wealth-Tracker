import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPortfolioChart } from "../client/src/lib/portfolio-chart";

const first = "2026-01-01";
const second = "2026-01-02";

function area(areaId: number, areaName: string, start: number, end: number) {
  return { areaId, areaName, series: [{ date: first, value: start }, { date: second, value: end }] };
}

test("reserved and duplicate area names cannot overwrite dates, totals or other lines", () => {
  const { rows, lines } = buildPortfolioChart({
    totalSeries: [{ date: second, value: 220 }, { date: first, value: 200 }],
    areaSeries: [
      area(9, "Gesamt", 60, 65),
      area(2, "date", 40, 45),
      area(7, "Depot", 30, 35),
      area(4, "Depot", 70, 75),
    ],
  });
  assert.deepEqual(rows, [
    { date: first, total: 200, area_9: 60, area_2: 40, area_7: 30, area_4: 70 },
    { date: second, total: 220, area_9: 65, area_2: 45, area_7: 35, area_4: 75 },
  ]);
  assert.deepEqual(lines, [
    { key: "area_9", label: "Gesamt (#9)" },
    { key: "area_2", label: "date" },
    { key: "area_7", label: "Depot (#7)" },
    { key: "area_4", label: "Depot (#4)" },
  ]);
});

test("renaming and reordering areas preserve their keys and values", () => {
  const before = buildPortfolioChart({
    totalSeries: [],
    areaSeries: [area(5, "Depot", 0, 20), area(1, "Konto", 25, 30)],
  });
  const after = buildPortfolioChart({
    totalSeries: [],
    areaSeries: [area(1, "area_5", 25, 30), area(5, "total", 0, 20)],
  });
  assert.deepEqual(after.rows, before.rows);
  assert.deepEqual(after.lines.map(l => l.key), before.lines.map(l => l.key).reverse());
  assert.equal(after.rows[0].area_5, 0);
  assert.equal(after.rows[0].total, undefined);
});
