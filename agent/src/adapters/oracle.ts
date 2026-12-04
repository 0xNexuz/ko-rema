import { ethers } from "ethers";
import { MarketKey, MOCK_ORACLE_ABI } from "@ko-rema/shared";

export interface OraclePriceReading {
  priceUsd: number;
  source: string;
  updatedAt: number;
}

const PYTH_HBAR_FEED_ID =
  "0x3728e591097635310e6341af53db8b7ee42da9b3a8d918f9463ce9cca886dfbd";
const STADER_MAINNET_API = "https://universe.staderlabs.com/hedera/tvl";

export class OracleAdapter {
  private readonly provider: ethers.JsonRpcProvider;
  private readonly mockOracleAddress: string;

  constructor(rpcUrl: string, mockOracleAddress = "", chainId = 296) {
    const net = ethers.Network.from(chainId);
    this.provider = new ethers.JsonRpcProvider(rpcUrl, net, { staticNetwork: net });
    this.mockOracleAddress = mockOracleAddress;
  }

  /**
   * Reads a real live oracle price:
   * 1. On testnet (when MOCK_ORACLE_ADDRESS is configured for the Bonzo exploit replay),
   *    reads directly from the deployed MockOracle smart contract on Hedera Testnet.
   * 2. On mainnet / general markets, reads live Pyth Hermes HBAR/USD + Stader HBARX ratio
   *    or CoinGecko live spot feed for SAUCE.
   * Never returns hardcoded fake prices.
   */
  async getPrice(marketKey: MarketKey, tokenAddress: string): Promise<OraclePriceReading> {
    // 1. On-chain MockOracle (explicitly for testnet exploit replay)
    if (this.mockOracleAddress && this.mockOracleAddress !== ethers.ZeroAddress) {
      const oracle = new ethers.Contract(
        this.mockOracleAddress,
        MOCK_ORACLE_ABI,
        this.provider
      );
      const [priceE8, updatedAt] = await oracle.getPrice(tokenAddress);
      const parsed = Number(priceE8) / 1e8;
      if (parsed > 0) {
        return {
          priceUsd: parsed,
          source: `On-chain Testnet MockOracle (${this.mockOracleAddress.slice(0, 10)}...)`,
          updatedAt: Number(updatedAt),
        };
      }
    }

    // 2. Live Pyth Hermes HBAR/USD (used for HBAR and HBARX)
    if (marketKey === "hbar" || marketKey === "hbarx") {
      const url = `https://hermes.pyth.network/v2/updates/price/latest?ids[]=${PYTH_HBAR_FEED_ID}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) {
        throw new Error(`Pyth Hermes oracle HTTP ${res.status} for ${marketKey}`);
      }
      const json = (await res.json()) as {
        parsed?: Array<{ price: { price: string; expo: number; publish_time: number } }>;
      };
      const entry = json.parsed?.[0]?.price;
      if (!entry) {
        throw new Error(`Pyth Hermes returned empty feed for ${marketKey}`);
      }
      const hbarUsd = Number(entry.price) * Math.pow(10, entry.expo);
      if (!Number.isFinite(hbarUsd) || hbarUsd <= 0) {
        throw new Error(`Invalid Pyth HBAR/USD price reading: ${hbarUsd}`);
      }

      if (marketKey === "hbar") {
        return {
          priceUsd: Math.round(hbarUsd * 1e6) / 1e6,
          source: "Pyth Hermes HBAR/USD (live)",
          updatedAt: entry.publish_time,
        };
      }

      // Live Stader HBARX/HBAR exchange rate
      const ratio = await this.fetchLiveHbarxRatio();
      return {
        priceUsd: Math.round(hbarUsd * ratio * 1e6) / 1e6,
        source: `Pyth Hermes HBAR/USD x Stader HBARX Ratio (${ratio.toFixed(4)})`,
        updatedAt: entry.publish_time,
      };
    }

    // 3. Live SAUCE/USD reference feed (SaucerSwap public tokens API)
    const sauceRes = await fetch("https://api.saucerswap.finance/tokens/0.0.731861", {
      signal: AbortSignal.timeout(6000),
    });
    if (!sauceRes.ok) {
      throw new Error(`Live SAUCE oracle feed unavailable (HTTP ${sauceRes.status})`);
    }
    const sauceJson = (await sauceRes.json()) as { priceUsd?: number | string };
    const sauceUsd = Number(sauceJson.priceUsd ?? 0);
    if (!Number.isFinite(sauceUsd) || sauceUsd <= 0) {
      throw new Error("Live SAUCE price feed returned invalid value");
    }
    return {
      priceUsd: sauceUsd,
      source: "SaucerSwap Reference Price Feed (live)",
      updatedAt: Math.floor(Date.now() / 1000),
    };
  }

  private async fetchLiveHbarxRatio(): Promise<number> {
    const res = await fetch(STADER_MAINNET_API, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) {
      throw new Error(`Stader live HBARX exchange-rate API returned HTTP ${res.status}`);
    }
    const json = (await res.json()) as { exchangeRate?: number | string; hbarxRate?: number | string };
    const rate = Number(json.exchangeRate ?? json.hbarxRate ?? 0);
    if (!Number.isFinite(rate) || rate <= 0) {
      throw new Error("Stader API did not return a valid live HBARX exchange rate");
    }
    return rate;
  }
}
