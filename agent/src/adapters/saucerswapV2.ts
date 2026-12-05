import { ethers } from "ethers";
import { HEDERA_MAINNET_CONTRACTS, MarketKey, QUOTER_V2_ABI } from "@ko-rema/shared";

export interface LiveV2Calibration {
  spotPriceUsd: number;
  impliedReserveUsdc: number;
  routeDescription: string;
  swapPathHex: string;
  poolIds: string[];
}

interface SaucerSwapV2Pool {
  contractId: string;
  fee: number;
  amountA: string;
  amountB: string;
  liquidity: string;
  tokenA: { id: string; symbol: string; decimals: number; priceUsd: number };
  tokenB: { id: string; symbol: string; decimals: number; priceUsd: number };
}

const SAUCERSWAP_V2_POOLS_API = "https://api.saucerswap.finance/v2/pools";

export class SaucerSwapV2Adapter {
  private readonly provider: ethers.JsonRpcProvider;
  private readonly quoter: ethers.Contract;
  private poolsCache: { fetchedAt: number; pools: SaucerSwapV2Pool[] } | null = null;
  private poolsInFlight: Promise<SaucerSwapV2Pool[]> | null = null;

  constructor(rpcUrl: string, quoterAddress: string, chainId = 295) {
    const net = ethers.Network.from(chainId);
    this.provider = new ethers.JsonRpcProvider(rpcUrl, net, { staticNetwork: net });
    this.quoter = new ethers.Contract(quoterAddress, QUOTER_V2_ABI, this.provider);
  }

  private async fetchLiveV2Pools(): Promise<SaucerSwapV2Pool[]> {
    if (this.poolsCache && Date.now() - this.poolsCache.fetchedAt < 30_000) {
      return this.poolsCache.pools;
    }
    if (this.poolsInFlight) {
      return this.poolsInFlight;
    }
    this.poolsInFlight = (async () => {
      try {
        const res = await fetch(SAUCERSWAP_V2_POOLS_API, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) {
          throw new Error(`SaucerSwap V2 pools API returned HTTP ${res.status}`);
        }
        const pools = (await res.json()) as SaucerSwapV2Pool[];
        if (!Array.isArray(pools) || pools.length === 0) {
          throw new Error("SaucerSwap V2 pools API returned empty pool list");
        }
        this.poolsCache = { fetchedAt: Date.now(), pools };
        return pools;
      } finally {
        this.poolsInFlight = null;
      }
    })();
    return this.poolsInFlight;
  }

  private findPool(
    pools: SaucerSwapV2Pool[],
    tokenId1: string,
    tokenId2: string
  ): SaucerSwapV2Pool | null {
    const candidates = pools.filter(
      (p) =>
        (p.tokenA?.id === tokenId1 && p.tokenB?.id === tokenId2) ||
        (p.tokenA?.id === tokenId2 && p.tokenB?.id === tokenId1)
    );
    if (candidates.length === 0) return null;
    // Choose deepest pool by USD value of tokenA + tokenB reserves
    return candidates.sort((a, b) => this.poolTvlUsd(b) - this.poolTvlUsd(a))[0];
  }

  private poolReserveUsd(pool: SaucerSwapV2Pool, tokenId: string): number {
    if (pool.tokenA.id === tokenId) {
      const units = Number(pool.amountA) / Math.pow(10, pool.tokenA.decimals);
      return units * Number(pool.tokenA.priceUsd || 0);
    }
    const units = Number(pool.amountB) / Math.pow(10, pool.tokenB.decimals);
    return units * Number(pool.tokenB.priceUsd || 0);
  }

  private poolTvlUsd(pool: SaucerSwapV2Pool): number {
    const usdA =
      (Number(pool.amountA) / Math.pow(10, pool.tokenA.decimals)) *
      Number(pool.tokenA.priceUsd || 0);
    const usdB =
      (Number(pool.amountB) / Math.pow(10, pool.tokenB.decimals)) *
      Number(pool.tokenB.priceUsd || 0);
    return usdA + usdB;
  }

  private poolTokenPriceUsd(pool: SaucerSwapV2Pool, tokenId: string): number {
    if (pool.tokenA.id === tokenId) return Number(pool.tokenA.priceUsd || 0);
    return Number(pool.tokenB.priceUsd || 0);
  }

  /**
   * Calibrates a live executable SaucerSwap V2 exit curve from real mainnet V2 CLMM pools
   * (e.g., USDC/HBAR 0.0.3964804, HBARX/HBAR 0.0.3961531, SAUCE/HBAR 0.0.3951117, USDC/SAUCE 0.0.3964860).
   * Compares direct token->USDC vs multi-hop token->WHBAR->USDC and picks the deepest executable route.
   */
  async calibrateLiveMarket(marketKey: MarketKey, collateralTokenAddress: string): Promise<LiveV2Calibration> {
    const pools = await this.fetchLiveV2Pools();
    const usdcId = HEDERA_MAINNET_CONTRACTS.usdcTokenId;
    const whbarId = HEDERA_MAINNET_CONTRACTS.whbarTokenId;
    const targetId =
      marketKey === "hbarx"
        ? HEDERA_MAINNET_CONTRACTS.hbarxTokenId
        : marketKey === "sauce"
          ? HEDERA_MAINNET_CONTRACTS.sauceTokenId
          : whbarId;

    const usdcAddr = HEDERA_MAINNET_CONTRACTS.usdcAddress;
    const whbarAddr = HEDERA_MAINNET_CONTRACTS.whbarAddress;

    const directPool = this.findPool(pools, targetId, usdcId);
    const hop1Pool = targetId !== whbarId ? this.findPool(pools, targetId, whbarId) : null;
    const hop2Pool = this.findPool(pools, whbarId, usdcId);

    const directDepthUsdc = directPool ? this.poolReserveUsd(directPool, usdcId) : 0;
    const hopDepthUsdc =
      hop1Pool && hop2Pool
        ? Math.min(
            this.poolReserveUsd(hop1Pool, whbarId),
            this.poolReserveUsd(hop2Pool, usdcId)
          )
        : 0;

    if (directDepthUsdc <= 0 && hopDepthUsdc <= 0) {
      throw new Error(`No live SaucerSwap V2 liquidity found for ${marketKey} (${targetId})`);
    }

    // Use the deeper route (on Hedera Mainnet, HBARX & SAUCE route deeper via WHBAR -> USDC)
    if (hopDepthUsdc > directDepthUsdc && hop1Pool && hop2Pool) {
      const spotUsd = this.poolTokenPriceUsd(hop1Pool, targetId);
      const totalFeeFactor = (1 - hop1Pool.fee / 1_000_000) * (1 - hop2Pool.fee / 1_000_000);
      // Active concentrated liquidity depth conservatively scaled to executable tick band (~25% of pool side)
      const effectiveDepth = Math.round(hopDepthUsdc * 0.25 * 100) / 100;
      const swapPathHex = ethers.solidityPacked(
        ["address", "uint24", "address", "uint24", "address"],
        [collateralTokenAddress, hop1Pool.fee, whbarAddr, hop2Pool.fee, usdcAddr]
      );
      return {
        spotPriceUsd: spotUsd * totalFeeFactor,
        impliedReserveUsdc: effectiveDepth,
        routeDescription: `SaucerSwap V2 ${marketKey.toUpperCase()}->WHBAR(${hop1Pool.fee / 10000}%)->USDC(${hop2Pool.fee / 10000}%) [${hop1Pool.contractId} + ${hop2Pool.contractId}]`,
        swapPathHex,
        poolIds: [hop1Pool.contractId, hop2Pool.contractId],
      };
    }

    const pool = directPool!;
    const spotUsd = this.poolTokenPriceUsd(pool, targetId);
    const feeFactor = 1 - pool.fee / 1_000_000;
    const effectiveDepth = Math.round(directDepthUsdc * 0.25 * 100) / 100;
    const swapPathHex = ethers.solidityPacked(
      ["address", "uint24", "address"],
      [collateralTokenAddress, pool.fee, usdcAddr]
    );
    return {
      spotPriceUsd: spotUsd * feeFactor,
      impliedReserveUsdc: effectiveDepth,
      routeDescription: `SaucerSwap V2 ${marketKey.toUpperCase()}->USDC(${pool.fee / 10000}%) [${pool.contractId}]`,
      swapPathHex,
      poolIds: [pool.contractId],
    };
  }

  /**
   * Direct on-chain QuoterV2 staticCall helper (Hedera Mainnet 0.0.3949424).
   */
  async quoteOnChainQuoterV2(pathHex: string, amountInRaw: bigint): Promise<bigint | null> {
    try {
      const res = await this.quoter.quoteExactInput.staticCall(pathHex, amountInRaw);
      return BigInt(res[0]);
    } catch {
      return null;
    }
  }

  buildAmmCurve(calibration: LiveV2Calibration): (collateralSize: number) => number {
    return (collateralSize: number) => {
      if (
        collateralSize <= 0 ||
        calibration.spotPriceUsd <= 0 ||
        calibration.impliedReserveUsdc <= 0
      ) {
        return 0;
      }
      const dxUsd = collateralSize * calibration.spotPriceUsd;
      return (calibration.impliedReserveUsdc * dxUsd) / (calibration.impliedReserveUsdc + dxUsd);
    };
  }
}
