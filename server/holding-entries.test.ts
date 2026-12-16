import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import express from "express";
import { getQuantityOnDate } from "./timeseries";

const app = express();
app.use(express.json());
const server = createServer(app);
let base: string;
let db: typeof import("./storage").db;
let storage: typeof import("./storage").storage;
let holdingId: number;

before(async () => {
  process.env.DB_PATH = ":memory:";
  ({ db, storage } = await import("./storage"));
  const { registerRoutes } = await import("./routes");
  // Register before seeding so the startup price fetch has no assets.
  const placeholder = await storage.createArea({ name: "Test" });
  await registerRoutes(server, app);
  await storage.deleteArea(placeholder.id);
  const { seedDatabase } = await import("./seed");
  await seedDatabase();
  await selectGold();
  seed = await entries();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = "http://127.0.0.1:" + address.port + "/api";
});

after(() => {
  server.close();
  db.$client.close();
});

async function selectGold() {
  const gold = (await storage.getAllAssets()).find(a => a.name === "Gold 1g")!;
  holdingId = (await storage.getAllHoldings()).find(h => h.assetId === gold.id)!.id;
}

const entries = () => storage.getEntriesByHolding(holdingId);
let seed: Awaited<ReturnType<typeof entries>>;
beforeEach(async () => {
  for (const entry of await entries()) await storage.deleteHoldingEntry(entry.id);
});

async function write(path: string, body: unknown, status = 201, method = "POST") {
  const res = await fetch(base + path, {
    method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(res.status, status);
  return res.json();
}

function add(validFrom: string, quantity: number, validTo: string | null = null) {
  return write("/holding-entries", { holdingId, validFrom, validTo, quantity });
}

test("gold purchases agree across seed, POST and export/import", async () => {
  await add("2025-06-01", 100);
  await add("2025-08-15", 100);
  const created = await entries();
  const backup = await (await fetch(base + "/export")).json();
  await write("/import", backup, 200);
  await selectGold();
  for (const rows of [seed, created, await entries()]) {
    assert.equal(getQuantityOnDate(rows, "2025-08-14"), 100);
    assert.equal(getQuantityOnDate(rows, "2025-08-15"), 200);
  }
});

test("same-day and backdated purchases add independently, PATCH corrects only one lot", async () => {
  await add("2025-08-15", 100);
  const second = await add("2025-08-15", 25);
  await add("2025-06-01", 50);
  assert.equal(getQuantityOnDate(await entries(), "2025-08-14"), 50);
  assert.equal(getQuantityOnDate(await entries(), "2025-08-15"), 175);
  await write(`/holding-entries/${second.id}`, { quantity: 20, validFrom: "2025-07-01" }, 200, "PATCH");
  assert.equal(getQuantityOnDate(await entries(), "2025-07-01"), 70);
  assert.equal(getQuantityOnDate(await entries(), "2025-08-15"), 170);
});

test("partial sale splits one lot, retaining its end and adjacent periods", async () => {
  const lot = await add("2024-01-01", 3, "2024-04-30");
  await add("2024-01-01", 10);
  await add("2024-05-01", 1);
  await write(`/holding-entries/${lot.id}/change`, { validFrom: "2024-03-01", quantity: 2 });
  const rows = await entries();
  assert.equal(rows.find(e => e.id === lot.id)?.validTo, "2024-02-29");
  assert.equal(getQuantityOnDate(rows, "2024-02-29"), 13);
  assert.equal(getQuantityOnDate(rows, "2024-03-01"), 12);
  assert.equal(getQuantityOnDate(rows, "2024-04-30"), 12);
  assert.equal(getQuantityOnDate(rows, "2024-05-01"), 11);
});

test("an open lot can change and then close on its last inclusive day", async () => {
  const lot = await add("2025-11-01", 3);
  const remaining = await write(`/holding-entries/${lot.id}/change`, { validFrom: "2025-12-01", quantity: 2 });
  assert.equal(remaining.validTo, null);
  await write(`/holding-entries/${remaining.id}/close`, { validTo: "2025-12-31" }, 200);
  const rows = await entries();
  assert.equal(getQuantityOnDate(rows, "2025-11-30"), 3);
  assert.equal(getQuantityOnDate(rows, "2025-12-01"), 2);
  assert.equal(getQuantityOnDate(rows, "2026-01-01"), 0);
});

test("invalid dates and negative quantities leave history untouched", async () => {
  const lot = await add("2025-01-01", 3, "2025-04-30");
  const original = await entries();
  const path = `/holding-entries/${lot.id}`;
  for (const validFrom of ["2025-01-01", "2025-02-29", "2025-05-01"]) {
    await write(path + "/change", { validFrom, quantity: 1 }, 400);
  }
  await write(path, { validFrom: "2025-05-01" }, 400, "PATCH");
  await write(path + "/close", { validTo: "2024-12-31" }, 400);
  await write("/holding-entries", { holdingId, validFrom: "2025-01-01", quantity: -1 }, 400);
  assert.deepEqual(await entries(), original);
});

test("a failed successor insert rolls back the close", async () => {
  const lot = await add("2025-01-01", 3);
  db.$client.exec(`CREATE TEMP TRIGGER fail_change BEFORE INSERT ON holding_entries
    BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;`);
  try {
    await assert.rejects(storage.changeHoldingEntry(lot.id, {
      validFrom: "2025-03-01", quantity: 2,
    }), /simulated failure/);
    assert.deepEqual(await entries(), [lot]);
  } finally {
    db.$client.exec("DROP TRIGGER fail_change");
  }
});
