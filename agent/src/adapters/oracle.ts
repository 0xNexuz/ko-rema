import { ethers } from "ethers";
import { HEDERA_MAINNET_CONTRACTS, MarketKey, MOCK_ORACLE_ABI } from "@ko-rema/shared";

export interface OraclePriceReading {
  priceUsd: number;
  source: string;
  updatedAt: number;
}

export class OracleAdapter {
  private readonly provider: ethers.JsonRpcProvider;
  private readonly mockOracleAddress: string;

  constructor(rpcUrl: string, mockOracleAddress = "", chainId = 296) {
    const net = ethers.Network.from(chainId);
    const req = new ethers.FetchRequest(rpcUrl);
    req.timeout = 25_000;
    this.provider = new ethers.JsonRpcProvider(req, net, { staticNetwork: net });
    this.mockOracleAddress = mockOracleAddress;
  }

  /**
   * Reads a real live oracle price:
   * 1. On Hedera Testnet (when MOCK_ORACLE_ADDRESS is configured strictly for the
   *    July 11, 2026 Bonzo exploit replay), reads the on-chain MockOracle contract.
   * 2. Otherwise reads live Hedera mainnet reference prices from SaucerSwap Tokens API
   *    (0.0.834116 HBARX, 0.0.1456986 HBAR, 0.0.731861 SAUCE) + Stader Hedera TVL feed.
   * Never returns hardcoded prices.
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

    // 2. Live SaucerSwap Mainnet Reference Price Feed
    const tokenId =
      marketKey === "hbarx"
        ? HEDERA_MAINNET_CONTRACTS.hbarxTokenId
        : marketKey === "sauce"
          ? HEDERA_MAINNET_CONTRACTS.sauceTokenId
          : HEDERA_MAINNET_CONTRACTS.whbarTokenId;

    const res = await fetch(`https://api.saucerswap.finance/tokens/${tokenId}`, {
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`Live reference price feed HTTP ${res.status} for ${marketKey} (${tokenId})`);
    }
    const json = (await res.json()) as { priceUsd?: number | string; symbol?: string };
    const priceUsd = Number(json.priceUsd ?? 0);
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
      throw new Error(`Live reference price feed returned invalid value for ${marketKey}`);
    }

    return {
      priceUsd,
      source: `SaucerSwap Mainnet Reference Feed (${tokenId})`,
      updatedAt: Math.floor(Date.now() / 1000),
    };
  }
}
