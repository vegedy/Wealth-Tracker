import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test, type TestContext } from "node:test";
import { format } from "node:util";

const note = "PRIVATE-NOTE-9f31";
const price = 948372.6157;
const portfolio = {
  version: "2.0", currency: "EUR",
  areas: [{ id: 1, name: "Test" }],
  assets: [{ id: 1, name: "Test asset" }],
  holdings: [{ id: 1, areaId: 1, assetId: 1 }],
  holdingEntries: [{ holdingId: 1, quantity: 3, validFrom: "2025-01-01", note }],
  pricePoints: [{ assetId: 1, timestamp: "2025-01-01T12:00:00Z", pricePerUnit: price }],
};

let db: typeof import("./storage").db;
let storage: typeof import("./storage").storage;
let server: import("node:http").Server;
let base: string;

before(async () => {
  process.env.DB_PATH = ":memory:";
  ({ db, storage } = await import("./storage"));
  await storage.createArea({ name: "Test" });
  const { createApiServer } = await import("./api");
  ({ httpServer: server } = await createApiServer());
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

function captureLogs(t: TestContext) {
  const lines: string[] = [];
  for (const channel of ["log", "info", "warn", "error", "debug", "dir"] as const) {
    t.mock.method(console, channel, (...args: unknown[]) => {
      lines.push(format(...args));
    });
  }
  t.after(() => {
    const output = lines.join("\n");
    for (const secret of [note, String(price), "PRIVATE-KEY", "PRIVATE-QUERY", "PRIVATE-TICKER"]) {
      assert.ok(!output.includes(secret), "Portfolio data appeared in server logs");
    }
  });
  return lines;
}

function post(path: string, body: string) {
  return fetch(base + path, { method: "POST", headers: { "Content-Type": "application/json" }, body });
}

test("export returns the full portfolio but logs only request metadata", async t => {
  const logs = captureLogs(t);
  const imported = await post("/import", JSON.stringify(portfolio));
  assert.equal(imported.status, 200);
  const response = await fetch(base + "/export?filter=PRIVATE-QUERY");
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.holdingEntries[0].note, note);
  assert.equal(data.pricePoints[0].pricePerUnit, price);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /POST \/api\/import 200 in \d+ms$/);
  assert.match(logs[1], /GET \/api\/export 200 in \d+ms$/);
});

test("paths use the route template, including on client errors", async t => {
  const logs = captureLogs(t);
  const result = await post("/settings/PRIVATE-KEY", JSON.stringify({ value: note }));
  assert.equal(result.status, 200);
  const invalid = await post("/import?token=PRIVATE-QUERY", `{"note":"${note}","price":${price},`);
  assert.equal(invalid.status, 400);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /POST \/api\/settings\/:key 200 in \d+ms$/);
  assert.match(logs[1], /POST \/api\/\* 400 in \d+ms$/);
});

test("an export failure never exposes the error, stack or attached data", async t => {
  const logs = captureLogs(t);
  t.mock.method(storage, "getAllPricePoints", async () => {
    throw Object.assign(new Error(note), { body: portfolio, cause: new Error(String(price)) });
  });
  const response = await fetch(base + "/export");
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { message: "Internal Server Error" });
  assert.equal(logs.length, 1);
  assert.match(logs[0], /GET \/api\/export 500 in \d+ms$/);
});

test("failed ticker lookup does not log the provider URL or payload", async t => {
  const logs = captureLogs(t);
  const { getYahooFinance } = await import("./price-fetcher");
  const yf = await getYahooFinance();
  t.mock.method(yf, "quote", async () => { throw new Error(note); });
  // Keep the real search client, including its non-JSON HTTP error path.
  const request = globalThis.fetch;
  const provider = t.mock.method(globalThis, "fetch", async () =>
    new Response(note + price, { status: 503 }));
  const result = await request(base + "/assets/ticker-lookup?symbol=PRIVATE-TICKER");
  assert.equal(provider.mock.callCount(), 1);
  assert.equal(result.status, 502);
  assert.ok(logs.some(line => /GET \/api\/assets\/ticker-lookup 502 in \d+ms$/.test(line)));
});

test("startup logs do not identify holdings or repeat provider errors", async t => {
  const logs = captureLogs(t);
  const { getYahooFinance } = await import("./price-fetcher");
  const yf = await getYahooFinance();
  const asset = await storage.createAsset({ name: note, symbol: "PRIVATE-TICKER.DE", sourceType: "known_market_asset" });
  t.after(() => storage.deleteAsset(asset.id));
  const chart = t.mock.method(yf, "chart", async () => { throw new Error(String(price)); });
  const { createApiServer } = await import("./api");
  await createApiServer();
  // The startup fetch runs in the background. All I/O is stubbed or in memory.
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(chart.mock.callCount(), 1);
  assert.ok(logs.includes("Market price update incomplete"));
});
