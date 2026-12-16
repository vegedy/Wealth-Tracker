/**
 * Price Fetcher Service
 *
 * Fetches historical and current prices for known_market_asset assets
 * using the yahoo-finance2 library. All prices are converted to EUR.
 *
 * Supported symbols:
 * - Stocks: Append ".DE" for Frankfurt or use USD ticker (auto-converts via EUR=X)
 * - Gold per gram: "GC=F" (gold futures per troy oz, divided by 31.1035)
 * - Silver per gram: "SI=F" (silver futures per troy oz, divided by 31.1035)
 * - Or use EURUSD=X for conversion
 *
 * Yahoo Finance ticker conventions for EUR-denominated prices:
 * - AAPL → USD price (needs EUR conversion)
 * - SAP.DE → EUR price (Frankfurt)
 * - GC=F → Gold futures in USD per troy oz
 * - SI=F → Silver futures in USD per troy oz
 */

import { storage, type DailyPrice } from "./storage";
import type { Asset } from "../shared/schema";

type FetchMode = "incremental" | "full";
type FetchResult = { added: number; updated?: number; error?: string };

let yahooFinance: InstanceType<typeof import("yahoo-finance2").default>;

async function getYahooFinance() {
  if (!yahooFinance) {
    const { default: YahooFinance } = await import("yahoo-finance2");
    yahooFinance = new YahooFinance();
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

export async function fetchPricesForAsset(
  asset: Asset,
  mode: FetchMode = "incremental",
): Promise<FetchResult> {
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

    // EURUSD=X is USD per EUR. Never overwrite historical prices with a guessed rate.
    let rate = 1;
    if (mapping.needsEurConversion) {
      const fx = await yf.quote("EURUSD=X");
      const value = fx?.regularMarketPrice;
      if (value === undefined || !Number.isFinite(value) || value <= 0) {
        return { added: 0, error: "Kein gültiger EUR/USD-Wechselkurs" };
      }
      rate = value;
    }

    // Only days with a usable close are covered. A missing day is not a deletion.
    const prices = new Map<string, DailyPrice>();
    for (const { date, close } of result.quotes) {
      if (close === null) continue;
      const timestamp = date.toISOString();
      const day = timestamp.slice(0, 10);
      if (day < period1 || day >= period2) continue;
      const pricePerUnit = Math.round((close / mapping.divisor / rate) * 10000) / 10000;
      if (!Number.isFinite(close) || !Number.isFinite(pricePerUnit) || pricePerUnit <= 0) {
        return { added: 0, error: `Ungültiger Schlusskurs für ${mapping.ticker} am ${day}` };
      }
      const previous = prices.get(day);
      if (!previous || previous.timestamp < timestamp) {
        prices.set(day, { timestamp, pricePerUnit });
      }
    }
    if (!prices.size) {
      return { added: 0, error: `Keine gültigen Kurse für ${mapping.ticker}` };
    }

    return storage.saveYahooPrices(asset, prices);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { added: 0, error: `Fehler beim Abrufen: ${message}` };
  }
}

export async function fetchAllMarketPrices(mode: FetchMode = "incremental") {
  const allAssets = await storage.getAllAssets();
  const results: (FetchResult & { assetName: string })[] = [];
  for (const asset of allAssets) {
    if (asset.sourceType !== "known_market_asset") continue;
    const result = await fetchPricesForAsset(asset, mode);
    results.push({ assetName: asset.name, ...result });
  }
  return { results };
}
