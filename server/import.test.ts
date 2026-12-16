import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, test } from "node:test";
import express from "express";

let db: typeof import("./storage").db;
const app = express();
app.use(express.json());
const server = createServer(app);
let base: string;

const backup = {
  version: "2.0", currency: "EUR",
  areas: [{ id: 1, name: "Depot" }],
  assets: [{ id: 1, name: "Münze", sourceType: "custom_manual" }],
  holdings: [{ id: 1, areaId: 1, assetId: 1, unit: "Stück" }],
  holdingEntries: [{ id: 1, holdingId: 1, quantity: 3, validFrom: "2025-01-01" }],
  pricePoints: [
    { id: 1, assetId: 1, timestamp: "2025-01-01T12:00:00Z", pricePerUnit: 10 },
    { id: 2, assetId: 1, timestamp: "2025-02-01T12:00:00Z", pricePerUnit: 0 },
  ],
};

async function upload(body: unknown, mode?: string) {
  return fetch(base + "/api/import" + (mode === undefined ? "" : "?mode=" + mode), {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

async function snapshot() {
  const response = await fetch(base + "/api/export");
  assert.equal(response.status, 200);
  const { exportedAt, ...data } = await response.json();
  return data;
}

before(async () => {
  // Set the path before importing any module that opens the database.
  process.env.DB_PATH = ":memory:";
  const storageModule = await import("./storage");
  db = storageModule.db;
  const { registerRoutes } = await import("./routes");
  // Avoid the demo seed and background Yahoo requests during route registration.
  await storageModule.storage.createArea({ name: "Test" });
  await registerRoutes(server, app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = "http://127.0.0.1:" + address.port;
});

after(() => {
  server.close();
  db.$client.close();
});

beforeEach(async () => {
  const response = await upload(backup);
  assert.equal(response.status, 200, await response.text());
});

test("rejects malformed files with a field path before any database write", async () => {
  const original = await snapshot();
  const changes = () => db.$client.prepare("SELECT total_changes()").pluck().get();
  const initial = changes();
  const invalid: [string, unknown][] = [
    ["holdingEntries", { ...backup, holdingEntries: {} }],
    ["holdingEntries", { ...backup, holdingEntries: undefined }],
    ["version", { ...backup, version: "3.0" }],
    ["version", { ...backup, version: undefined }],
    ["currency", { ...backup, currency: undefined }],
    ["currency", { ...backup, currency: "USD" }],
    ["areas.0.name", { ...backup, areas: [{ name: " " }] }],
    ["assets.0.category", { ...backup, assets: [{ ...backup.assets[0], category: "unknown" }] }],
    ["assets.1.id", { ...backup, assets: [...backup.assets, ...backup.assets] }],
    ["holdings.0.areaId", { ...backup, holdings: [{ ...backup.holdings[0], areaId: 404 }] }],
    ["holdingEntries.0.holdingId", { ...backup, holdingEntries: [{ ...backup.holdingEntries[0], holdingId: 7 }] }],
    ["holdingEntries.0.validFrom", { ...backup, holdingEntries: [{ ...backup.holdingEntries[0], validFrom: "" }] }],
    ["holdingEntries.0.validTo", { ...backup, holdingEntries: [{ ...backup.holdingEntries[0], validTo: "2024-12-31" }] }],
    ["holdingEntries.0.validFrom", { ...backup, holdingEntries: [{ ...backup.holdingEntries[0], validFrom: "2025-02-29" }] }],
    ["holdingEntries.0.quantity", { ...backup, holdingEntries: [{ ...backup.holdingEntries[0], quantity: "3" }] }],
    ["pricePoints.0.pricePerUnit", { ...backup, pricePoints: [{ ...backup.pricePoints[0], price_per_unit: 0 }] }],
    ["pricePoints.0.timestamp", { ...backup, pricePoints: [{ ...backup.pricePoints[0], timestamp: "invalid" }] }],
    ["pricePoints.1.pricePerUnit", { ...backup, pricePoints: [backup.pricePoints[0], { ...backup.pricePoints[1], pricePerUnit: -1 }] }],
  ];
  for (const [path, body] of invalid) {
    const response = await upload(body);
    assert.equal(response.status, 400, path);
    assert.equal((await response.json()).path, path);
  }
  assert.equal((await upload(backup, "invalid")).status, 400);
  assert.equal(changes(), initial);
  assert.deepEqual(await snapshot(), original);
});

test("append rejects missing references even when matching IDs exist in SQLite", async () => {
  const original = await snapshot();
  const result = await upload({
    ...backup, assets: [], holdings: [], holdingEntries: [],
    pricePoints: [{ ...backup.pricePoints[0], assetId: original.assets[0].id }],
  }, "append");
  assert.equal(result.status, 400);
  assert.equal((await result.json()).path, "pricePoints.0.assetId");
  assert.deepEqual(await snapshot(), original);
});

test("round-trips an exported zero price in replace and append mode", async () => {
  const response = await fetch(base + "/api/export");
  const exported = await response.json();
  assert.equal(exported.pricePoints[1].pricePerUnit, 0);
  for (const mode of ["replace", "append"]) {
    const result = await upload(exported, mode);
    assert.equal(result.status, 200, await result.text());
    const data = await snapshot();
    assert.equal(data.areas.length, mode === "replace" ? 1 : 2);
    const holding = data.holdings.at(-1);
    assert.equal(holding.areaId, data.areas.at(-1).id);
    assert.equal(holding.assetId, data.assets.at(-1).id);
    assert.equal(data.holdingEntries.at(-1).holdingId, holding.id);
    const prices = data.pricePoints.filter((p: { assetId: number }) => p.assetId === holding.assetId);
    assert.deepEqual(prices.map((p: { pricePerUnit: number }) => p.pricePerUnit), [10, 0]);
  }
});

test("accepts v1 exports without entries and preserves snake_case zero prices", async () => {
  const result = await upload({
    ...backup, version: "1.0", holdingEntries: undefined,
    holdings: [{ id: 1, area_id: 1, asset_id: 1, quantity: 4 }],
    pricePoints: [{ asset_id: 1, timestamp: backup.pricePoints[0].timestamp, price_per_unit: 0 }],
  });
  assert.equal(result.status, 200, await result.text());
  const data = await snapshot();
  assert.equal(data.holdings[0].quantity, 4);
  const purchase = await fetch(base + "/api/holding-entries", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ holdingId: data.holdings[0].id, quantity: 2, validFrom: "2025-03-01" }),
  });
  assert.equal(purchase.status, 201);
  const { getQuantityOnDate } = await import("./timeseries");
  const history = (await snapshot()).holdingEntries;
  assert.equal(getQuantityOnDate(history, "2025-02-28"), 4);
  assert.equal(getQuantityOnDate(history, "2025-03-01"), 6);
  assert.equal(data.pricePoints[0].pricePerUnit, 0);
});

for (const mode of ["replace", "append"]) {
  test(mode + " rolls back all five tables if the last insert fails", async () => {
    const original = await snapshot();
    db.$client.exec(`
      CREATE TEMP TRIGGER fail_last BEFORE INSERT ON price_points
      WHEN NEW.price_per_unit = 0 BEGIN
        SELECT RAISE(ABORT, 'simulated failure');
      END;
    `);
    try {
      const response = await upload({ ...backup, areas: [{ id: 1, name: "Neu" }] }, mode);
      assert.equal(response.status, 500);
      assert.doesNotMatch(await response.text(), /simulated failure/);
      assert.deepEqual(await snapshot(), original);
    } finally {
      db.$client.exec("DROP TRIGGER fail_last");
    }
  });
}
