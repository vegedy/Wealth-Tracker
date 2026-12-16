type Point = { date: string; value: number };

export type PortfolioSeries = {
  totalSeries: Point[];
  areaSeries: { areaId: number; areaName: string; series: Point[] }[];
};

type ChartRow = {
  date: string;
  total?: number;
  [key: `area_${number}`]: number | undefined;
};

export function buildPortfolioChart(data?: PortfolioSeries) {
  const rows = new Map<string, ChartRow>();
  function rowFor(date: string): ChartRow {
    let row = rows.get(date);
    if (!row) {
      row = { date };
      rows.set(date, row);
    }
    return row;
  }

  for (const { date, value } of data?.totalSeries ?? []) {
    rowFor(date).total = value;
  }

  const areas = data?.areaSeries ?? [];
  // Disambiguate labels in the legend and tooltip without using them as data keys.
  const counts = new Map<string, number>([["Gesamt", 1]]);
  for (const { areaName } of areas) {
    counts.set(areaName, (counts.get(areaName) ?? 0) + 1);
  }

  const lines = areas.map(({ areaId, areaName, series }) => {
    const key = `area_${areaId}` as const;
    for (const { date, value } of series) {
      rowFor(date)[key] = value;
    }
    const label = counts.get(areaName) === 1 ? areaName : `${areaName} (#${areaId})`;
    return { key, label };
  });

  return {
    lines,
    rows: Array.from(rows.values()).sort((a, b) => a.date.localeCompare(b.date)),
  };
}
