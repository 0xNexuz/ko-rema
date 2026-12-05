import { ethers } from "ethers";
import { MarketKey, MOCK_ORACLE_ABI } from "@ko-rema/shared";

export interface OraclePriceReading {
  priceUsd: number;
  source: string;
  updatedAt: number;
  /** True only while the Bonzo replay script has just written a price to the testnet MockOracle. */
  replayActive: boolean;
}

/** How long a fresh MockOracle write counts as an active attack replay. */
export const REPLAY_WINDOW_SECONDS = 15 * 60;

const COINGECKO_IDS: Record<MarketKey, string> = {
  hbar: "hedera-hashgraph",
  hbarx: "hbarx",
  sauce: "saucerswap",
};

/**
 * Oracle price for a market, from sources that are independent of SaucerSwap.
 *
 * Normal lending: an off-DEX reference price. HBAR is the median of Coinbase spot and the
 * CoinGecko cross-exchange aggregate; HBARX and SAUCE use the CoinGecko aggregate. Neither is
 * read from SaucerSwap's own API, so min(oracle, exit) compares two different sources.
 *
 * Attack replay: the testnet MockOracle plays the role of the on-chain feed Bonzo trusted.
 * It is only used when the replay script wrote to it within the last REPLAY_WINDOW_SECONDS.
 * A stale replay price is ignored, so a restart never re-trips the breaker on an old replay.
 */
export class OracleAdapter {
  private readonly provider: ethers.JsonRpcProvider;
  private readonly mockOracleAddress: string;
  private cache: { fetchedAt: number; prices: Record<string, { usd: number; at: number }> } | null =
    null;
  private inFlight: Promise<Record<string, { usd: number; at: number }>> | null = null;
  private coinbaseCache: { fetchedAt: number; usd: number } | null = null;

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
        };
      }
    } catch {
      // MockOracle unreachable: fall through to the independent feed.
    }
    return null;
  }

  async getIndependentPrice(marketKey: MarketKey): Promise<OraclePriceReading> {
    const prices = await this.fetchCoinGecko();
    const cg = prices[COINGECKO_IDS[marketKey]];

    if (marketKey === "hbar") {
      const coinbase = await this.fetchCoinbaseHbar().catch(() => null);
      const readings = [cg?.usd, coinbase].filter(
        (v): v is number => typeof v === "number" && Number.isFinite(v) && v > 0
      );
      if (readings.length === 0) throw new Error("No independent HBAR price available");
      const priceUsd =
        readings.length === 2 ? (readings[0] + readings[1]) / 2 : readings[0];
      return {
        priceUsd,
        source:
          readings.length === 2
            ? "Independent: Coinbase HBAR-USD + CoinGecko aggregate (median)"
            : coinbase
              ? "Independent: Coinbase HBAR-USD"
              : "Independent: CoinGecko aggregate",
        updatedAt: cg?.at ?? Math.floor(Date.now() / 1000),
        replayActive: false,
      };
    }

    if (!cg || !(cg.usd > 0)) {
      throw new Error(`No independent price available for ${marketKey}`);
    }
    return {
      priceUsd: cg.usd,
      source: `Independent: CoinGecko aggregate (${COINGECKO_IDS[marketKey]})`,
      updatedAt: cg.at,
      replayActive: false,
    };
  }

  private async fetchCoinGecko(): Promise<Record<string, { usd: number; at: number }>> {
    if (this.cache && Date.now() - this.cache.fetchedAt < 60_000) return this.cache.prices;
    if (this.inFlight) return this.inFlight;
    this.inFlight = (async () => {
      try {
        const ids = Object.values(COINGECKO_IDS).join(",");
        const res = await fetch(
          `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_last_updated_at=true`,
          { signal: AbortSignal.timeout(10_000) }
        );
        if (!res.ok) throw new Error(`CoinGecko HTTP ${res.status}`);
        const json = (await res.json()) as Record<string, { usd?: number; last_updated_at?: number }>;
        const prices: Record<string, { usd: number; at: number }> = {};
        for (const [id, v] of Object.entries(json)) {
          if (typeof v?.usd === "number") {
            prices[id] = { usd: v.usd, at: v.last_updated_at ?? Math.floor(Date.now() / 1000) };
          }
        }
        this.cache = { fetchedAt: Date.now(), prices };
        return prices;
      } catch (err) {
        // Serve the last good reading for up to 10 minutes if CoinGecko rate limits us.
        if (this.cache && Date.now() - this.cache.fetchedAt < 10 * 60_000) return this.cache.prices;
        throw err;
      } finally {
        this.inFlight = null;
      }
    })();
    return this.inFlight;
  }

  private async fetchCoinbaseHbar(): Promise<number> {
    if (this.coinbaseCache && Date.now() - this.coinbaseCache.fetchedAt < 30_000) {
      return this.coinbaseCache.usd;
    }
    const res = await fetch("https://api.coinbase.com/v2/prices/HBAR-USD/spot", {
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) throw new Error(`Coinbase HTTP ${res.status}`);
    const json = (await res.json()) as { data?: { amount?: string } };
    const usd = Number(json.data?.amount);
    if (!(usd > 0)) throw new Error("Coinbase returned no HBAR price");
    this.coinbaseCache = { fetchedAt: Date.now(), usd };
    return usd;
  }
}
