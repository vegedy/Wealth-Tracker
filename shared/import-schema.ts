import { z } from "zod";

export const importMode = z.enum(["replace", "append"]).default("replace");
export type ImportMode = z.infer<typeof importMode>;

const id = z.number().int().positive().safe();
const name = z.string().refine(value => value.trim().length > 0, "Darf nicht leer sein");
const amount = z.number().finite().nonnegative();
const date = z.string().date();
const timestamp = z.string().datetime({ offset: true }).refine(
  value => Number.isFinite(Date.parse(value)), "Ungültiger Zeitstempel",
);
const auditDate = timestamp.or(z.literal("")).optional();
const record = { id: id.optional(), createdAt: auditDate };
const entity = { ...record, updatedAt: auditDate };

// Older files use snake_case. Reject ambiguous input instead of silently choosing a value.
function normalizeKeys(value: unknown, ctx: z.RefinementCtx) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const row: Record<string, unknown> = Object.create(null);
  for (const [key, field] of Object.entries(value)) {
    const normalized = key.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
    if (normalized in row) {
      ctx.addIssue({ code: "custom", path: [normalized], message: "Feld doppelt angegeben" });
    }
    row[normalized] = field;
  }
  return row;
}

const area = z.object({
  ...entity, name, description: z.string().nullish(),
}).strict();

const asset = z.object({
  ...entity, name,
  category: z.enum(["stock", "etf", "crypto", "metal", "cash", "custom"]).default("custom"),
  sourceType: z.enum(["known_market_asset", "custom_manual", "cash"]).default("custom_manual"),
  symbol: z.string().nullish(),
  metadata: z.string().nullish(),
}).strict().refine(a => a.sourceType !== "known_market_asset" || a.symbol?.trim(), {
  path: ["symbol"], message: "Markt-Assets benötigen ein Symbol",
});

const period = { validFrom: date.or(z.literal("")), validTo: date.nullish() };
function checkPeriod(row: { validFrom: string; validTo?: string | null }, ctx: z.RefinementCtx) {
  if (row.validTo && row.validTo < row.validFrom) {
    ctx.addIssue({ code: "custom", path: ["validTo"], message: "Ende liegt vor dem Beginn" });
  }
}

const holding = z.object({
  ...entity, ...period, areaId: id, assetId: id,
  unit: name.default("Stück"), quantity: amount, validFrom: period.validFrom.default(""),
}).strict();

const entry = z.object({
  ...record, ...period, holdingId: id, quantity: amount, note: z.string().nullish(),
}).strict().superRefine(checkPeriod);

const price = z.object({
  ...record, assetId: id, timestamp, pricePerUnit: amount,
  source: z.enum(["manual", "yahoo", "cash_static"]).default("manual"),
}).strict();

const common = {
  currency: z.literal("EUR"),
  exportedAt: timestamp.optional(),
  areas: z.array(z.preprocess(normalizeKeys, area)),
  assets: z.array(z.preprocess(normalizeKeys, asset)),
  pricePoints: z.array(z.preprocess(normalizeKeys, price)),
};
const entries = z.array(z.preprocess(normalizeKeys, entry));

export const importSchema = z.discriminatedUnion("version", [
  z.object({
    ...common, version: z.literal("1.0"),
    holdings: z.array(z.preprocess(normalizeKeys, holding.superRefine(checkPeriod))),
    holdingEntries: entries.default([]),
  }).strict(),
  z.object({
    ...common, version: z.literal("2.0"),
    holdings: z.array(z.preprocess(normalizeKeys,
      holding.extend({ quantity: amount.default(0) }).superRefine(checkPeriod))),
    holdingEntries: entries,
  }).strict(),
]).superRefine((data, ctx) => {
  function error(path: (string | number)[], message: string) {
    ctx.addIssue({ code: "custom", path, message });
  }
  function ids(table: "areas" | "assets" | "holdings" | "holdingEntries" | "pricePoints") {
    const seen = new Set<number>();
    data[table].forEach(({ id }, index) => {
      if (id === undefined) return;
      if (seen.has(id)) error([table, index, "id"], "Doppelte ID");
      seen.add(id);
    });
    return seen;
  }

  const areas = ids("areas");
  const assets = ids("assets");
  const holdings = ids("holdings");
  ids("holdingEntries");
  ids("pricePoints");
  const legacy = new Set(data.holdings.filter(h => h.quantity && !h.validFrom).map(h => h.id));
  data.holdings.forEach((h, i) => {
    if (!areas.has(h.areaId)) error(["holdings", i, "areaId"], "Unbekannter Bereich");
    if (!assets.has(h.assetId)) error(["holdings", i, "assetId"], "Unbekanntes Asset");
  });
  data.holdingEntries.forEach((e, i) => {
    if (!holdings.has(e.holdingId)) error(["holdingEntries", i, "holdingId"], "Unbekanntes Holding");
    // The legacy migration may have copied an empty start date from the holding.
    if (!e.validFrom && !legacy.has(e.holdingId)) {
      error(["holdingEntries", i, "validFrom"], "Startdatum fehlt");
    }
  });
  data.pricePoints.forEach((p, i) => {
    if (!assets.has(p.assetId)) error(["pricePoints", i, "assetId"], "Unbekanntes Asset");
  });
});

export type ImportData = z.infer<typeof importSchema>;

export function importError(error: z.ZodError) {
  const issue = error.issues[0];
  const path = issue.path.join(".") || "$";
  let reason = "Ungültiger Wert";
  if (issue.code === "custom") reason = issue.message;
  else if (issue.code === "invalid_type" && issue.received === "undefined") reason = "Pflichtfeld fehlt";
  else if (issue.code === "unrecognized_keys") reason = "Unbekanntes Feld: " + issue.keys[0];
  else if (path === "version") reason = "Unterstützte Versionen sind 1.0 und 2.0";
  else if (path === "currency") reason = "Nur EUR wird unterstützt";
  else if (issue.code === "invalid_type" && issue.expected === "array") reason = "Liste erwartet";
  return { path, message: `Importfehler bei ${path}: ${reason}` };
}
