/**
 * Price Fetcher Service
 *
 * Fetches historical and current prices for known_market_asset assets
 * using the yahoo-finance2 library. All prices are converted to EUR.
 *
 * Supported symbols:
 * - Stocks: Append ".DE" for Frankfurt or use USD ticker (auto-converts via EURUSD=X)
 * - Gold per gram: "GC=F" (gold futures per troy oz, divided by 31.1035)
 * - Silver per gram: "SI=F" (silver futures per troy oz, divided by 31.1035)
 *
 * Yahoo Finance ticker conventions for EUR-denominated prices:
 * - AAPL → USD price (needs EUR conversion)
 * - SAP.DE → EUR price (Frankfurt)
 * - GC=F → Gold futures in USD per troy oz
 * - SI=F → Silver futures in USD per troy oz
 */

import { storage, type DailyPrice } from "./storage";
import type { Asset, PriceFetchResult } from "../shared/schema";

type FetchMode = "incremental" | "full";
type FxHistory = ReadonlyMap<string, number>;

let yahooFinance: InstanceType<typeof import("yahoo-finance2").default>;

export async function getYahooFinance() {
  if (!yahooFinance) {
    const { default: YahooFinance } = await import("yahoo-finance2");
    yahooFinance = new YahooFinance({
      // Validation diagnostics can contain the entire provider response.
      validation: { logErrors: false, logOptionsErrors: false },
      fetch: async (input, init) => {
        const response = await fetch(input, init);
        // yahoo-finance2 otherwise prints the request URL (including ticker)
        // for HTTP errors without a structured Yahoo error. Allow redirects.
        if (response.status >= 400) {
          await response.body?.cancel();
          throw new Error(`Yahoo Finance HTTP ${response.status}`);
        }
        return response;
      },
    });
  }
  return yahooFinance;
}

const TROY_OZ_TO_GRAMS = 31.1035;

/**
 * Map our internal symbols to Yahoo Finance tickers and metadata.
 */
function getYahooTicker(asset: Asset): { ticker: string; divisor: number; needsEurConversion: boolean } | null {
  const sym = (asset.symbol || "").toUpperCase().trim();
  if (!sym) return null;

  // Precious metals
  if (sym === "XAU" || sym === "GOLD") {
    return { ticker: "GC=F", divisor: TROY_OZ_TO_GRAMS, needsEurConversion: true };
  }
  if (sym === "XAG" || sym === "SILVER") {
    return { ticker: "SI=F", divisor: TROY_OZ_TO_GRAMS, needsEurConversion: true };
  }

  // EUR-denominated tickers (German exchanges)
  if (sym.endsWith(".DE") || sym.endsWith(".F") || sym.endsWith(".PA") || sym.endsWith(".AS") || sym.endsWith(".MI")) {
    return { ticker: sym, divisor: 1, needsEurConversion: false };
  }

  // Crypto (usually in USD)
  if (sym.endsWith("-USD") || sym.endsWith("-EUR")) {
    const needsConversion = sym.endsWith("-USD");
    return { ticker: sym, divisor: 1, needsEurConversion: needsConversion };
  }

  // Default: US stock ticker → needs EUR conversion
  return { ticker: sym, divisor: 1, needsEurConversion: true };
}

const DAY_MS = 86_400_000;

// EURUSD=X quotes USD per EUR. Midnight in the FX exchange's time zone
// can fall on the previous UTC day, including on the first day requested.
async function loadFxHistory(period1: string, period2: string, cache: Map<string, FxHistory>): Promise<FxHistory> {
  const key = period1 + "/" + period2;
  const cached = cache.get(key);
  if (cached) return cached;

  const yf = await getYahooFinance();
  const start = new Date(Date.parse(period1) - DAY_MS).toISOString().slice(0, 10);
  const fx = await yf.chart("EURUSD=X", { period1: start, period2, interval: "1d" });
  const tradingDay = new Intl.DateTimeFormat("en", {
    timeZone: fx.meta?.exchangeTimezoneName || "UTC",
    year: "numeric", month: "2-digit", day: "2-digit",
  });
  const rates = new Map<string, number>();
  for (const { date, close } of fx.quotes) {
    if (close === null || !Number.isFinite(close) || close <= 0) continue;
    if (!Number.isFinite(date.getTime())) continue;
    const parts = Object.fromEntries(tradingDay.formatToParts(date).map(p => [p.type, p.value]));
    const day = `${parts.year}-${parts.month}-${parts.day}`;
    if (day >= period1 && day < period2) rates.set(day, close);
  }
  cache.set(key, rates);
  return rates;
}

export async function fetchPricesForAsset(
  asset: Asset,
  mode: FetchMode = "incremental",
  fxCache = new Map<string, FxHistory>(),
): Promise<PriceFetchResult> {
  if (asset.sourceType !== "known_market_asset") return { added: 0 };

  const mapping = getYahooTicker(asset);
  if (!mapping) {
    return { added: 0, error: `Kein Ticker-Mapping für Symbol "${asset.symbol}"` };
  }

  try {
    const latest = mode === "incremental" ? await storage.getLatestPricePoint(asset.id) : undefined;
    const now = Date.now();
    const start = latest ? Date.parse(latest.timestamp) + DAY_MS : now - 365 * DAY_MS;
    const period1 = new Date(start).toISOString().slice(0, 10);
    const period2 = new Date(now).toISOString().slice(0, 10);
    if (period1 >= period2) return { added: 0 };

    const yf = await getYahooFinance();
    const result = await yf.chart(mapping.ticker, { period1, period2, interval: "1d" });
    if (!result?.quotes?.length) {
      return { added: 0, error: `Keine Daten von Yahoo Finance für ${mapping.ticker}` };
    }

    // Validate the entire asset response before writing or requesting FX data.
    const closes = new Map<string, { timestamp: string; close: number }>();
    for (const { date, close } of result.quotes) {
      if (close === null) continue;
      const timestamp = date.toISOString();
      const day = timestamp.slice(0, 10);
      if (day < period1 || day >= period2) continue;
      if (!Number.isFinite(close) || close <= 0) {
        return { added: 0, error: `Ungültiger Schlusskurs für ${mapping.ticker} am ${day}` };
      }
      const previous = closes.get(day);
      if (!previous || previous.timestamp < timestamp) closes.set(day, { timestamp, close });
    }
    if (!closes.size) return { added: 0, error: `Keine gültigen Kurse für ${mapping.ticker}` };

    let rates: FxHistory | undefined;
    if (mapping.needsEurConversion) {
      try {
        rates = await loadFxHistory(period1, period2, fxCache);
      } catch {
        return {
          added: 0, error: "EUR/USD-Tageskurse konnten nicht geladen werden",
          missingFxDays: Array.from(closes.keys()).sort(),
        };
      }
    }

    const prices = new Map<string, DailyPrice>();
    const missingFxDays: string[] = [];
    for (const [day, { timestamp, close }] of Array.from(closes)) {
      const rate = rates ? rates.get(day) : 1;
      if (rate === undefined) {
        missingFxDays.push(day);
        continue;
      }
      const pricePerUnit = Math.round((close / mapping.divisor / rate) * 10000) / 10000;
      if (!Number.isFinite(pricePerUnit) || pricePerUnit <= 0) {
        return { added: 0, error: `Ungültiger EUR-Preis für ${mapping.ticker} am ${day}` };
      }
      prices.set(day, { timestamp, pricePerUnit });
    }
    missingFxDays.sort();
    if (!prices.size) return { added: 0, error: "Keine passenden EUR/USD-Tageskurse", missingFxDays };

    const saved = storage.saveYahooPrices(asset, prices);
    return missingFxDays.length ? { ...saved, missingFxDays } : saved;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { added: 0, error: `Fehler beim Abrufen: ${message}` };
  }
}

export async function fetchAllMarketPrices(mode: FetchMode = "incremental") {
  // Reuse a history only within this batch, never across refreshes.
  const fxCache = new Map<string, FxHistory>();
  const allAssets = await storage.getAllAssets();
  const results: (PriceFetchResult & { assetName: string })[] = [];
  for (const asset of allAssets) {
    if (asset.sourceType !== "known_market_asset") continue;
    const result = await fetchPricesForAsset(asset, mode, fxCache);
    results.push({ assetName: asset.name, ...result });
  }
  return { results };
}
