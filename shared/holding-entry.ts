import { z } from "zod";
import type { HoldingEntry } from "./schema";

export const entryFields = z.object({
  holdingId: z.number().int().positive().safe(),
  quantity: z.number().finite().nonnegative(),
  validFrom: z.string().date(),
  validTo: z.string().date().nullish(),
  note: z.string().nullish(),
}).strict();

export function checkPeriod(row: { validFrom: string; validTo?: string | null }, ctx: z.RefinementCtx) {
  if (row.validTo && row.validTo < row.validFrom) {
    ctx.addIssue({ code: "custom", path: ["validTo"], message: "Ende liegt vor dem Beginn" });
  }
}

export function isEntryActiveOnDate(entry: HoldingEntry, date: string): boolean {
  // Legacy entries can have an empty (unbounded) start.
  return entry.validFrom <= date && (!entry.validTo || date <= entry.validTo);
}
