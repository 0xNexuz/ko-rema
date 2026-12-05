import { ethers } from "ethers";
import { HEDERA_MAINNET_CONTRACTS, MarketKey, QUOTER_V2_ABI } from "@ko-rema/shared";

export interface QuoteRoute {
  description: string;
  /** Mainnet path (real token addresses) used for QuoterV2. */
  mainnetPathHex: string;
  poolIds: string[];
}

export interface LiveV2Calibration {
  /** Spot sell price per token, from the smallest real quote (fees included). */
  spotPriceUsd: number;
  /** USDC-side reserve of the shallowest pool on the chosen route, from the pools API (informational). */
  impliedReserveUsdc: number;
  routeDescription: string;
  /** Path handed to LoanBook.liquidateChunk on the deployment network (first hop = deployed collateral token). */
  swapPathHex: string;
  poolIds: string[];
  routes: QuoteRoute[];
  referencePriceUsd: number;
  decimals: number;
}

export interface QuoteSample {
  size: number;
  usdcOut: number;
  route: string;
}

export interface QuotedCurve {
  samples: QuoteSample[];
  /** USDC out for any size, interpolated between real QuoterV2 quotes; flat past the deepest quote that filled. */
  curve: (collateralSize: number) => number;
  source: "saucerswap_quoterv2";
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

/**
 * Public Hedera mainnet JSON-RPC endpoints that allow eth_call into SaucerSwap's QuoterV2.
 * (hashio.io refuses calls to the quoter contract, so it is only the last resort.)
 */
const MAINNET_QUOTE_RPCS = [
  "https://295.rpc.thirdweb.com",
  "https://hedera.linkpool.pro",
  "https://mainnet.hashio.io/api",
];

/** USD sizes sampled on every curve refresh (converted to tokens at the reference price). */
const SAMPLE_USD_SIZES = [20, 200, 1_000, 5_000, 20_000, 75_000, 250_000, 1_000_000];

const quoterIface = new ethers.Interface(QUOTER_V2_ABI);

export class SaucerSwapV2Adapter {
  private readonly quoterAddress: string;
  private poolsCache: { fetchedAt: number; pools: SaucerSwapV2Pool[] } | null = null;
  private poolsInFlight: Promise<SaucerSwapV2Pool[]> | null = null;
  private readonly curveCache = new Map<string, { fetchedAt: number; samples: QuoteSample[] }>();
  private readonly rpcs: string[];

  constructor(rpcUrl: string, quoterAddress: string, _chainId = 295) {
    this.quoterAddress = quoterAddress;
    // Quote-friendly public RPCs first, then the configured URL (usually hashio) as a last resort.
    this.rpcs = Array.from(new Set([...MAINNET_QUOTE_RPCS, rpcUrl].filter(Boolean)));
  }

  private async fetchLiveV2Pools(): Promise<SaucerSwapV2Pool[]> {
    if (this.poolsCache && Date.now() - this.poolsCache.fetchedAt < 60_000) {
      return this.poolsCache.pools;
    }
    if (this.poolsInFlight) return this.poolsInFlight;
    this.poolsInFlight = (async () => {
      try {
        const res = await fetch(SAUCERSWAP_V2_POOLS_API, { signal: AbortSignal.timeout(20_000) });
        if (!res.ok) throw new Error(`SaucerSwap V2 pools API returned HTTP ${res.status}`);
        const pools = (await res.json()) as SaucerSwapV2Pool[];
        if (!Array.isArray(pools) || pools.length === 0) {
          throw new Error("SaucerSwap V2 pools API returned an empty pool list");
        }
        this.poolsCache = { fetchedAt: Date.now(), pools };
        return pools;
      } catch (err) {
        if (this.poolsCache) return this.poolsCache.pools;
        throw err;
      } finally {
        this.poolsInFlight = null;
      }
    })();
    return this.poolsInFlight;
  }

  private findPool(pools: SaucerSwapV2Pool[], a: string, b: string): SaucerSwapV2Pool | null {
    const candidates = pools.filter(
      (p) =>
        (p.tokenA?.id === a && p.tokenB?.id === b) || (p.tokenA?.id === b && p.tokenB?.id === a)
    );
    if (candidates.length === 0) return null;
    return candidates.sort((x, y) => this.poolTvlUsd(y) - this.poolTvlUsd(x))[0];
  }

  private sideUsd(pool: SaucerSwapV2Pool, tokenId: string): number {
    const t = pool.tokenA.id === tokenId ? pool.tokenA : pool.tokenB;
    const amt = pool.tokenA.id === tokenId ? pool.amountA : pool.amountB;
    return (Number(amt) / Math.pow(10, t.decimals)) * Number(t.priceUsd || 0);
  }

  private poolTvlUsd(pool: SaucerSwapV2Pool): number {
    return this.sideUsd(pool, pool.tokenA.id) + this.sideUsd(pool, pool.tokenB.id);
  }

  private tokenPriceUsd(pool: SaucerSwapV2Pool, tokenId: string): number {
    return Number((pool.tokenA.id === tokenId ? pool.tokenA : pool.tokenB).priceUsd || 0);
  }

  /**
   * Finds every live SaucerSwap V2 route from the collateral to USDC (direct, and via WHBAR),
   * so QuoterV2 can be asked for each and the better fill kept.
   */
  async calibrateLiveMarket(
    marketKey: MarketKey,
    collateralTokenAddress: string
  ): Promise<LiveV2Calibration> {
    const pools = await this.fetchLiveV2Pools();
    const c = HEDERA_MAINNET_CONTRACTS;
    const usdcId = c.usdcTokenId;
    const whbarId = c.whbarTokenId;
    const targetId =
      marketKey === "hbarx" ? c.hbarxTokenId : marketKey === "sauce" ? c.sauceTokenId : whbarId;
    const targetAddr =
      marketKey === "hbarx" ? c.hbarxAddress : marketKey === "sauce" ? c.sauceAddress : c.whbarAddress;
    const decimals =
      marketKey === "hbarx" ? c.hbarxDecimals : marketKey === "sauce" ? c.sauceDecimals : c.whbarDecimals;

    const routes: QuoteRoute[] = [];
    let execPath = "";
    let referencePriceUsd = 0;
    let reserve = 0;

    const direct = this.findPool(pools, targetId, usdcId);
    if (direct) {
      routes.push({
        description: `SaucerSwap V2 ${marketKey.toUpperCase()}->USDC (${direct.fee / 10000}%) [${direct.contractId}]`,
        mainnetPathHex: ethers.solidityPacked(
          ["address", "uint24", "address"],
          [targetAddr, direct.fee, c.usdcAddress]
        ),
        poolIds: [direct.contractId],
      });
      referencePriceUsd = this.tokenPriceUsd(direct, targetId);
      reserve = this.sideUsd(direct, usdcId);
      execPath = ethers.solidityPacked(
        ["address", "uint24", "address"],
        [collateralTokenAddress, direct.fee, c.usdcAddress]
      );
    }

    const hop1 = targetId !== whbarId ? this.findPool(pools, targetId, whbarId) : null;
    const hop2 = this.findPool(pools, whbarId, usdcId);
    if (hop1 && hop2) {
      routes.push({
        description: `SaucerSwap V2 ${marketKey.toUpperCase()}->WHBAR (${hop1.fee / 10000}%)->USDC (${hop2.fee / 10000}%) [${hop1.contractId} + ${hop2.contractId}]`,
        mainnetPathHex: ethers.solidityPacked(
          ["address", "uint24", "address", "uint24", "address"],
          [targetAddr, hop1.fee, c.whbarAddress, hop2.fee, c.usdcAddress]
        ),
        poolIds: [hop1.contractId, hop2.contractId],
      });
      const hopReserve = Math.min(this.sideUsd(hop1, whbarId), this.sideUsd(hop2, usdcId));
      if (!direct || hopReserve > reserve) {
        reserve = hopReserve;
        referencePriceUsd = this.tokenPriceUsd(hop1, targetId);
        execPath = ethers.solidityPacked(
          ["address", "uint24", "address", "uint24", "address"],
          [collateralTokenAddress, hop1.fee, c.whbarAddress, hop2.fee, c.usdcAddress]
        );
      }
    }

    if (routes.length === 0 || referencePriceUsd <= 0) {
      throw new Error(`No live SaucerSwap V2 route found for ${marketKey}`);
    }

    return {
      spotPriceUsd: referencePriceUsd,
      impliedReserveUsdc: Math.round(reserve * 100) / 100,
      routeDescription: routes[0].description,
      swapPathHex: execPath,
      poolIds: routes.flatMap((r) => r.poolIds),
      routes,
      referencePriceUsd,
      decimals,
    };
  }

  /** QuoterV2 call that also returns each pool's sqrtPriceX96 after the swap (for price impact). */
  async quoteWithPriceAfter(
    pathHex: string,
    amountInRaw: bigint
  ): Promise<{ amountOut: bigint; sqrtPriceAfter: bigint[] } | null> {
    const data = quoterIface.encodeFunctionData("quoteExactInput", [pathHex, amountInRaw]);
    for (const url of this.rpcs) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: this.quoterAddress, data }, "latest"] }),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as { result?: string; error?: { message?: string } };
        if (json.result && json.result.length > 2) {
          const d = quoterIface.decodeFunctionResult("quoteExactInput", json.result);
          return { amountOut: BigInt(d[0]), sqrtPriceAfter: (d[1] as bigint[]).map((x) => BigInt(x)) };
        }
        if (json.error?.message && /revert|execution/i.test(json.error.message)) return null;
      } catch {
        // next RPC
      }
    }
    return null;
  }

  /** One real QuoterV2.quoteExactInput eth_call against Hedera mainnet. Null if the pool cannot fill it. */
  async quoteOnChainQuoterV2(pathHex: string, amountInRaw: bigint): Promise<bigint | null> {
    const data = quoterIface.encodeFunctionData("quoteExactInput", [pathHex, amountInRaw]);
    for (const url of this.rpcs) {
      try {
        const res = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(12_000),
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "eth_call",
            params: [{ to: this.quoterAddress, data }, "latest"],
          }),
        });
        if (!res.ok) continue;
        const json = (await res.json()) as { result?: string; error?: { message?: string } };
        if (json.result && json.result.length > 2) {
          const decoded = quoterIface.decodeFunctionResult("quoteExactInput", json.result);
          return BigInt(decoded[0]);
        }
        // An execution revert means the size cannot be filled; do not retry on another RPC.
        if (json.error?.message && /revert|execution/i.test(json.error.message)) return null;
      } catch {
        // try next RPC
      }
    }
    return null;
  }

  private async quoteBestRoute(
    cal: LiveV2Calibration,
    size: number
  ): Promise<QuoteSample | null> {
    if (!(size > 0)) return null;
    const raw = ethers.parseUnits(size.toFixed(cal.decimals), cal.decimals);
    if (raw <= 0n) return null;
    const results = await Promise.all(
      cal.routes.map(async (r) => {
        const out = await this.quoteOnChainQuoterV2(r.mainnetPathHex, raw);
        return out === null ? null : { size, usdcOut: Number(out) / 1e6, route: r.description };
      })
    );
    const ok = results.filter((r): r is QuoteSample => r !== null && r.usdcOut > 0);
    if (ok.length === 0) return null;
    return ok.sort((a, b) => b.usdcOut - a.usdcOut)[0];
  }

  /**
   * Builds the sell curve from real SaucerSwap QuoterV2 quotes on Hedera mainnet at a ladder of
   * sizes, plus the exact sizes passed in (for example the borrower's collateral amount).
   */
  async buildQuotedCurve(
    marketKey: MarketKey,
    cal: LiveV2Calibration,
    exactSizes: number[] = []
  ): Promise<QuotedCurve> {
    const cacheKey = marketKey;
    let ladder: QuoteSample[];
    const cached = this.curveCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 45_000) {
      ladder = cached.samples;
    } else {
      const sizes = SAMPLE_USD_SIZES.map((usd) => usd / cal.referencePriceUsd);
      // Quoted in parallel; the ladder stops at the first size the pools cannot fill.
      const quotes = await Promise.all(sizes.map((size) => this.quoteBestRoute(cal, size)));
      ladder = [];
      for (const q of quotes) {
        if (!q) break;
        ladder.push(q);
      }
      if (ladder.length === 0) {
        if (cached) {
          ladder = cached.samples;
        } else {
          throw new Error(`SaucerSwap QuoterV2 returned no quote for ${marketKey}`);
        }
      } else {
        this.curveCache.set(cacheKey, { fetchedAt: Date.now(), samples: ladder });
      }
    }

    const extra = (
      await Promise.all(exactSizes.filter((s) => s > 0).map((s) => this.quoteBestRoute(cal, s)))
    ).filter((q): q is QuoteSample => q !== null);

    const samples = [...ladder, ...extra].sort((a, b) => a.size - b.size);
    // Keep the curve monotone non-decreasing in output.
    for (let i = 1; i < samples.length; i++) {
      if (samples[i].usdcOut < samples[i - 1].usdcOut) samples[i].usdcOut = samples[i - 1].usdcOut;
    }

    const curve = (size: number): number => {
      if (!(size > 0) || samples.length === 0) return 0;
      const first = samples[0];
      if (size <= first.size) return (first.usdcOut / first.size) * size;
      for (let i = 1; i < samples.length; i++) {
        const a = samples[i - 1];
        const b = samples[i];
        if (size <= b.size) {
          const t = (size - a.size) / (b.size - a.size || 1);
          return a.usdcOut + t * (b.usdcOut - a.usdcOut);
        }
      }
      // Past the deepest quote that filled: assume no extra USDC can be recovered.
      return samples[samples.length - 1].usdcOut;
    };

    return { samples, curve, source: "saucerswap_quoterv2" };
  }
}
