import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { after, before, beforeEach, mock, test } from "node:test";
import express from "express";
import YahooFinance from "yahoo-finance2";

const app = express();
const server = createServer(app);
let base: string;
let db: typeof import("./storage").db;
let storage: typeof import("./storage").storage;

before(async () => {
  mock.method(Date, "now", () => Date.parse("2026-03-10T12:00:00Z"));
  process.env.DB_PATH = ":memory:";
  ({ db, storage } = await import("./storage"));
  // Register before adding market assets so startup never contacts Yahoo.
  await storage.createArea({ name: "Test" });
  const { registerRoutes } = await import("./routes");
  await registerRoutes(server, app);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  base = "http://127.0.0.1:" + address.port + "/api/prices/";
});

after(() => {
  mock.restoreAll();
  server.close();
  db.$client.close();
});

beforeEach(() => {
  db.$client.exec("DELETE FROM price_points; DELETE FROM assets");
});

function market(symbol: string) {
  return storage.createAsset({ name: symbol, symbol, sourceType: "known_market_asset" });
}

function save(assetId: number, date: string, pricePerUnit: number, source = "yahoo") {
  return storage.createPricePoint({ assetId, timestamp: date + "T12:00:00.000Z", pricePerUnit, source });
}

function quote(day: string, close: number | null) {
  return { date: new Date(day + "T09:00:00Z"), close };
}

async function refresh(endpoint = "refetch-all") {
  const response = await fetch(base + endpoint, { method: "POST" });
  assert.equal(response.status, 200);
  return (await response.json()).results;
}

test("full refresh updates only covered Yahoo days and is idempotent across mixed results", async t => {
  const good = await market("GOOD.DE");
  const failed = await market("FAIL.DE");
  const empty = await market("EMPTY.DE");
  const cash = await storage.createAsset({ name: "Cash", sourceType: "cash" });
  const preserved = [
    await save(good.id, "2024-01-01", 2),
    await save(good.id, "2026-03-02", 91, "manual"),
    await save(good.id, "2026-03-03", 15),
    await save(good.id, "2026-03-04", 17),
    await save(failed.id, "2026-03-02", 25),
    await save(empty.id, "2026-03-02", 30),
    await save(cash.id, "2026-03-02", 1, "cash_static"),
  ];
  await save(good.id, "2026-03-02", 10);
  await save(good.id, "2026-03-02", 11);
  const chart = t.mock.method(YahooFinance.prototype, "chart", async (ticker: string) => {
    if (ticker === "FAIL.DE") throw new Error("offline");
    if (ticker === "EMPTY.DE") return { quotes: [] };
    return { quotes: [
      quote("2024-01-01", 999), quote("2026-03-02", 12), quote("2026-03-03", null),
      quote("2026-03-05", 20), quote("2026-03-05", 20),
    ] };
  });

  const results = await refresh();
  assert.equal(chart.mock.callCount(), 3);
  assert.deepEqual(chart.mock.calls[0].arguments[1], {
    period1: "2025-03-10", period2: "2026-03-10", interval: "1d",
  });
  assert.deepEqual(results[0], { assetName: good.name, added: 1, updated: 1 });
  assert.match(results[1].error, /offline/);
  assert.match(results[2].error, /Keine Daten/);
  const snapshot = await storage.getAllPricePoints();
  for (const point of preserved) assert.deepEqual(snapshot.find(p => p.id === point.id), point);
  const yahoo = snapshot.filter(p => p.assetId === good.id && p.source === "yahoo");
  assert.deepEqual(yahoo.map(p => p.pricePerUnit), [2, 12, 15, 17, 20]);

  const repeated = await refresh();
  assert.deepEqual(repeated[0], { assetName: good.name, added: 0, updated: 0 });
  assert.deepEqual(await storage.getAllPricePoints(), snapshot);
});

test("invalid or unusable responses never cause a partial write", async t => {
  const asset = await market("BAD.DE");
  const original = await save(asset.id, "2026-03-02", 10);
  const responses = [
    [quote("2026-03-02", null)],
    [quote("2026-03-02", 22), quote("2026-03-03", NaN)],
    [quote("2026-03-02", 22), quote("invalid", 3)],
  ];
  let index = 0;
  t.mock.method(YahooFinance.prototype, "chart", async () => ({ quotes: responses[index] }));
  for (; index < responses.length; index++) {
    const [result] = await refresh();
    assert.ok(result.error);
    assert.deepEqual(await storage.getAllPricePoints(), [original]);
  }
});

test("unavailable exchange rates preserve the original EUR value", async t => {
  const asset = await market("USDTEST");
  const original = await save(asset.id, "2026-03-02", 10);
  t.mock.method(YahooFinance.prototype, "chart", async () => ({ quotes: [quote("2026-03-02", 120)] }));
  let rate = 0;
  t.mock.method(YahooFinance.prototype, "quote", async () => ({ regularMarketPrice: rate }));
  assert.ok((await refresh())[0].error);
  assert.deepEqual(await storage.getAllPricePoints(), [original]);
  rate = 1.2;
  assert.equal((await refresh())[0].updated, 1);
  assert.equal((await storage.getAllPricePoints())[0].pricePerUnit, 100);
});

test("a failed insert rolls back updates for that asset and allows the next asset to succeed", async t => {
  const first = await market("FIRST.DE");
  const second = await market("SECOND.DE");
  await save(first.id, "2026-03-02", 10);
  await save(first.id, "2026-03-02", 11);
  const original = await storage.getPricePointsByAsset(first.id);
  t.mock.method(YahooFinance.prototype, "chart", async () => ({
    quotes: [quote("2026-03-02", 22), quote("2026-03-03", 30)],
  }));
  db.$client.exec(`
    CREATE TEMP TRIGGER fail_price BEFORE INSERT ON price_points
    WHEN NEW.asset_id = ${first.id} BEGIN SELECT RAISE(ABORT, 'insert failed'); END;
  `);
  try {
    const [failure, success] = await refresh();
    assert.ok(failure.error);
    assert.equal(success.added, 2);
    assert.deepEqual(await storage.getPricePointsByAsset(first.id), original);
    assert.deepEqual((await storage.getPricePointsByAsset(second.id)).map(p => p.pricePerUnit), [22, 30]);
  } finally {
    db.$client.exec("DROP TRIGGER fail_price");
  }
});

test("a changed symbol invalidates an in-flight response", async t => {
  const asset = await market("OLD.DE");
  const original = await save(asset.id, "2026-03-02", 10);
  t.mock.method(YahooFinance.prototype, "chart", async () => {
    await storage.updateAsset(asset.id, { symbol: "NEW.DE" });
    return { quotes: [quote("2026-03-02", 22)] };
  });
  assert.ok((await refresh())[0].error);
  assert.deepEqual(await storage.getAllPricePoints(), [original]);
});

test("incremental requests still start after the last stored day", async t => {
  const asset = await market("TEST.DE");
  const old = await save(asset.id, "2026-03-02", 10);
  const chart = t.mock.method(YahooFinance.prototype, "chart", async () => ({
    quotes: [quote("2026-03-02", 99), quote("2026-03-03", 12)],
  }));
  assert.equal((await refresh("fetch-all"))[0].added, 1);
  assert.equal(chart.mock.calls[0].arguments[1].period1, "2026-03-03");
  const points = await storage.getAllPricePoints();
  assert.deepEqual(points[0], old);
  assert.equal(points[1].pricePerUnit, 12);
});
