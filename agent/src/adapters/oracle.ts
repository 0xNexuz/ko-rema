import { ethers } from "ethers";
import { MarketKey, MOCK_ORACLE_ABI } from "@ko-rema/shared";

export interface OraclePriceReading {
  priceUsd: number;
  source: string;
  updatedAt: number;
  /** True only while the Bonzo replay has just written a price to the testnet MockOracle. */
  replayActive: boolean;
  /** True when the price comes from centralized exchange order books only (no DEX volume mixed in). */
  dexIndependent: boolean;
  /** Each source's price, and how far apart the highest and lowest are. */
  sources?: Array<{ name: string; usd: number }>;
  sourceSpreadBps?: number;
}

/** How long a fresh MockOracle write counts as an active attack replay. */
export const REPLAY_WINDOW_SECONDS = 5 * 60;

/** Prices older than these are never used. */
const MAX_AGE_LIVE_MS = 2 * 60_000; // exchange spot tickers
const MAX_AGE_RATE_MS = 48 * 3600_000; // Stader HBARX exchange rate is published daily
const MAX_AGE_AGGREGATE_S = 30 * 60; // aggregator fallback (DefiLlama / CoinGecko)

const AGGREGATOR_IDS: Record<MarketKey, string> = {
  hbar: "hedera-hashgraph",
  hbarx: "hbarx",
  sauce: "saucerswap",
};

type Quote = { name: string; usd: number };

const valid = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;

/**
 * Oracle price for a market, from sources that do not read SaucerSwap.
 *
 * - HBAR: the LOWER of Coinbase and KuCoin spot.
 * - HBARX: that HBAR price times Stader's published HBARX exchange rate (HBAR per HBARX).
 * - SAUCE: the LOWER of Gate and MEXC spot.
 * A lender takes the lowest source, not the median: to inflate a lowest-of price an attacker has
 * to push every book, while a median of two moves when only the cheapest book is pushed.
 * Only if every exchange source is down does it fall back to the DefiLlama aggregate, which can
 * include SaucerSwap volume; the reading is then marked dexIndependent=false and says so.
 *
 * Attack replay: the testnet MockOracle plays the role of the on-chain feed Bonzo trusted. It is
 * only used for REPLAY_WINDOW_SECONDS after the replay writes to it.
 */
export class OracleAdapter {
  private readonly provider: ethers.JsonRpcProvider;
  private readonly mockOracleAddress: string;
  private readonly cache = new Map<string, { at: number; value: number }>();

  constructor(rpcUrl: string, mockOracleAddress = "", chainId = 296) {
    const net = ethers.Network.from(chainId);
    const req = new ethers.FetchRequest(rpcUrl);
    req.timeout = 25_000;
    this.provider = new ethers.JsonRpcProvider(req, net, { staticNetwork: net });
    this.mockOracleAddress = mockOracleAddress;
  }

  async getPrice(marketKey: MarketKey, tokenAddress: string): Promise<OraclePriceReading> {
    const replay = await this.readActiveReplay(tokenAddress);
    if (replay) return replay;
    return this.getIndependentPrice(marketKey);
  }

  private async readActiveReplay(tokenAddress: string): Promise<OraclePriceReading | null> {
    if (!this.mockOracleAddress || this.mockOracleAddress === ethers.ZeroAddress) return null;
    try {
      const oracle = new ethers.Contract(this.mockOracleAddress, MOCK_ORACLE_ABI, this.provider);
      const [priceE8, updatedAt] = await oracle.getPrice(tokenAddress);
      const parsed = Number(priceE8) / 1e8;
      const age = Math.floor(Date.now() / 1000) - Number(updatedAt);
      if (parsed > 0 && age >= 0 && age <= REPLAY_WINDOW_SECONDS) {
        return {
          priceUsd: parsed,
          source: `Attack replay feed (testnet MockOracle ${this.mockOracleAddress.slice(0, 10)}..., written ${age}s ago)`,
          updatedAt: Number(updatedAt),
          replayActive: true,
          dexIndependent: false,
        };
      }
    } catch {
      // MockOracle unreachable: fall through to the independent feed.
    }
    return null;
  }

  /** Cached fetch of one number; serves the cached value only while it is younger than maxAgeMs. */
  private async cached(key: string, maxAgeMs: number, fresh: number, load: () => Promise<number>): Promise<number> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < fresh) return hit.value;
    try {
      const value = await load();
      if (!valid(value)) throw new Error(`${key} returned no price`);
      this.cache.set(key, { at: Date.now(), value });
      return value;
    } catch (err) {
      if (hit && Date.now() - hit.at < maxAgeMs) return hit.value;
      throw err;
    }
  }

  private async json<T>(url: string): Promise<T> {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(8_000),
      headers: { accept: "application/json", "user-agent": "ko-rema-agent/1.0" },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
    return (await res.json()) as T;
  }

  private async exchangeQuotes(market: "hbar" | "sauce"): Promise<Quote[]> {
    const loaders: Array<[string, () => Promise<number>]> =
      market === "hbar"
        ? [
            ["Coinbase", async () => Number((await this.json<{ data?: { amount?: string } }>("https://api.coinbase.com/v2/prices/HBAR-USD/spot")).data?.amount)],
            ["KuCoin", async () => Number((await this.json<{ data?: { price?: string } }>("https://api.kucoin.com/api/v1/market/orderbook/level1?symbol=HBAR-USDT")).data?.price)],
          ]
        : [
            ["Gate", async () => Number((await this.json<Array<{ last?: string }>>("https://api.gateio.ws/api/v4/spot/tickers?currency_pair=SAUCE_USDT"))[0]?.last)],
            ["MEXC", async () => Number((await this.json<{ price?: string }>("https://api.mexc.com/api/v3/ticker/price?symbol=SAUCEUSDT")).price)],
          ];
    const results = await Promise.all(
      loaders.map(async ([name, load]) => {
        try {
          return { name, usd: await this.cached(`${market}:${name}`, MAX_AGE_LIVE_MS, 20_000, load) };
        } catch {
          return null;
        }
      })
    );
    return results.filter((r): r is Quote => r !== null && valid(r.usd));
  }

  /** HBAR per HBARX, from Stader's public exchange rate (published daily). */
  private async staderRate(): Promise<number> {
    return this.cached("stader:hbarx", MAX_AGE_RATE_MS, 30 * 60_000, async () => {
      const j = await this.json<{ value?: number; createdAt?: number }>(
        "https://universe.staderlabs.com/hedera/exchangeRate"
      );
      if (j.createdAt && Date.now() - j.createdAt > MAX_AGE_RATE_MS) throw new Error("Stader rate is stale");
      return Number(j.value);
    });
  }

  private async aggregatorFallback(marketKey: MarketKey): Promise<OraclePriceReading> {
    const id = AGGREGATOR_IDS[marketKey];
    const j = await this.json<{ coins?: Record<string, { price?: number; timestamp?: number }> }>(
      `https://coins.llama.fi/prices/current/coingecko:${id}`
    );
    const c = j.coins?.[`coingecko:${id}`];
    const now = Math.floor(Date.now() / 1000);
    if (!c || !valid(c.price)) throw new Error(`No price available for ${marketKey}`);
    if (c.timestamp && now - c.timestamp > MAX_AGE_AGGREGATE_S) {
      throw new Error(`Only a stale price is available for ${marketKey}`);
    }
    return {
      priceUsd: c.price,
      source: `Fallback: DefiLlama aggregate (${id}), may include SaucerSwap volume`,
      updatedAt: c.timestamp ?? now,
      replayActive: false,
      dexIndependent: false,
    };
  }

  async getIndependentPrice(marketKey: MarketKey): Promise<OraclePriceReading> {
    const now = Math.floor(Date.now() / 1000);

    if (marketKey === "hbar" || marketKey === "sauce") {
      const quotes = await this.exchangeQuotes(marketKey);
      if (quotes.length > 0) {
        const vals = quotes.map((q) => q.usd);
        return {
          priceUsd: Math.min(...vals),
          source: `Exchange spot: lowest of ${quotes.map((q) => q.name).join(", ")}`,
          updatedAt: now,
          replayActive: false,
          dexIndependent: true,
          sources: quotes,
          sourceSpreadBps: Math.round(((Math.max(...vals) - Math.min(...vals)) / Math.min(...vals)) * 10_000),
        };
      }
      return this.aggregatorFallback(marketKey);
    }

    // HBARX = HBAR (exchange spot) x Stader exchange rate.
    const [hbarQuotes, rate] = await Promise.all([
      this.exchangeQuotes("hbar"),
      this.staderRate().catch(() => null),
    ]);
    if (hbarQuotes.length > 0 && valid(rate)) {
      const vals = hbarQuotes.map((q) => q.usd);
      return {
        priceUsd: Math.min(...vals) * rate,
        source: `Lowest HBAR spot (${hbarQuotes.map((q) => q.name).join(", ")}) x Stader rate ${rate.toFixed(4)} HBAR per HBARX`,
        updatedAt: now,
        replayActive: false,
        dexIndependent: true,
        sources: [...hbarQuotes, { name: "Stader HBAR per HBARX", usd: rate }],
        sourceSpreadBps: Math.round(((Math.max(...vals) - Math.min(...vals)) / Math.min(...vals)) * 10_000),
      };
    }
    return this.aggregatorFallback(marketKey);
  }
}
