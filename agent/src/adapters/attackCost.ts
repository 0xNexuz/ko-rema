import { ethers } from "ethers";
import { HEDERA_MAINNET_CONTRACTS, MarketKey } from "@ko-rema/shared";
import { SaucerSwapV2Adapter } from "./saucerswapV2.js";

/**
 * Cost to fake a collateral price.
 *
 * To steal from a lender with inflated collateral, an attacker has to raise BOTH prices Ko-Rema
 * looks at: the oracle (exchange order books) and the SaucerSwap pool. This measures what that
 * costs right now, from live data:
 * - Pool: real SaucerSwap QuoterV2 calls on mainnet, searching for the buy size that pushes the
 *   pool price up by the target (QuoterV2 returns the pool price after the swap).
 * - Oracle: the live ask side of each exchange order book the oracle reads. The oracle takes the
 *   LOWEST exchange price, so every book has to be pushed.
 * The target is the break-even inflation for a loan at the market's max LTV: at LTV L, faking the
 * price up by (1/L - 1) is the point where the loan is worth more than the real collateral.
 */

export interface VenueCost {
  venue: string;
  costUsd: number;
  /** False when the visible book ran out before the target; the cost is then a lower bound. */
  reachedTarget: boolean;
}

export interface AttackCostReport {
  marketKey: MarketKey;
  targetRisePct: number;
  totalCostUsd: number;
  isLowerBound: boolean;
  pool: VenueCost;
  books: VenueCost[];
  computedAt: string;
}

type Book = Array<[number, number]>;

const BOOKS: Record<"hbar" | "sauce", Array<{ venue: string; load: () => Promise<Book> }>> = {
  hbar: [
    {
      venue: "Coinbase HBAR-USD",
      load: async () =>
        ((await getJson<{ asks: string[][] }>("https://api.exchange.coinbase.com/products/HBAR-USD/book?level=2")).asks ?? []).map(
          ([p, q]) => [Number(p), Number(q)] as [number, number]
        ),
    },
    {
      venue: "KuCoin HBAR-USDT",
      load: async () =>
        ((await getJson<{ data?: { asks?: string[][] } }>("https://api.kucoin.com/api/v1/market/orderbook/level2_100?symbol=HBAR-USDT")).data?.asks ?? []).map(
          ([p, q]) => [Number(p), Number(q)] as [number, number]
        ),
    },
  ],
  sauce: [
    {
      venue: "Gate SAUCE-USDT",
      load: async () =>
        ((await getJson<{ asks: string[][] }>("https://api.gateio.ws/api/v4/spot/order_book?currency_pair=SAUCE_USDT&limit=100")).asks ?? []).map(
          ([p, q]) => [Number(p), Number(q)] as [number, number]
        ),
    },
    {
      venue: "MEXC SAUCE-USDT",
      load: async () =>
        ((await getJson<{ asks: string[][] }>("https://api.mexc.com/api/v3/depth?symbol=SAUCEUSDT&limit=1000")).asks ?? []).map(
          ([p, q]) => [Number(p), Number(q)] as [number, number]
        ),
    },
  ],
};

async function getJson<T>(url: string): Promise<T> {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(10_000),
    headers: { accept: "application/json", "user-agent": "ko-rema-agent/1.0" },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${new URL(url).host}`);
  return (await res.json()) as T;
}

/** USD needed to walk the ask side up by `rise` (0.6 = +60%). */
export function bookCostToRise(asks: Book, rise: number): { costUsd: number; reachedTarget: boolean } {
  const sorted = asks.filter(([p, q]) => p > 0 && q > 0).sort((a, b) => a[0] - b[0]);
  if (sorted.length === 0) return { costUsd: 0, reachedTarget: false };
  const target = sorted[0][0] * (1 + rise);
  let cost = 0;
  for (const [p, q] of sorted) {
    if (p >= target) return { costUsd: cost, reachedTarget: true };
    cost += p * q;
  }
  return { costUsd: cost, reachedTarget: false };
}

export class AttackCostService {
  private readonly cache = new Map<string, { at: number; report: AttackCostReport }>();

  constructor(private readonly v2: SaucerSwapV2Adapter) {}

  /** USD to push one pool's price up by `rise`, buying `token` with `quoteToken`. */
  private async poolCost(
    quoteToken: string,
    quoteDecimals: number,
    quoteUsd: number,
    token: string,
    fee: number,
    rise: number,
    label: string
  ): Promise<VenueCost> {
    const path = ethers.solidityPacked(["address", "uint24", "address"], [quoteToken, fee, token]);
    const unitsForUsd = (usd: number) => ethers.parseUnits((usd / quoteUsd).toFixed(quoteDecimals), quoteDecimals);
    const base = await this.v2.quoteWithPriceAfter(path, unitsForUsd(1));
    if (!base) return { venue: label, costUsd: 0, reachedTarget: false };
    const s0 = Number(base.sqrtPriceAfter[0]);
    const riseAt = async (usd: number): Promise<number | null> => {
      const r = await this.v2.quoteWithPriceAfter(path, unitsForUsd(usd));
      if (!r) return null;
      const ratio = (Number(r.sqrtPriceAfter[0]) / s0) ** 2;
      return Math.max(ratio, 1 / ratio) - 1;
    };

    // Grow until the move reaches the target, then bisect.
    let lo = 1;
    let hi = 100;
    let reached = false;
    for (let i = 0; i < 18; i++) {
      const r = await riseAt(hi);
      if (r === null) break; // pool cannot fill: the cost is at least `lo`
      if (r >= rise) {
        reached = true;
        break;
      }
      lo = hi;
      hi *= 2.5;
      if (hi > 50_000_000) break;
    }
    if (!reached) return { venue: label, costUsd: Math.round(lo), reachedTarget: false };
    for (let i = 0; i < 9; i++) {
      const mid = (lo + hi) / 2;
      const r = await riseAt(mid);
      if (r !== null && r >= rise) hi = mid;
      else lo = mid;
    }
    return { venue: label, costUsd: Math.round(hi), reachedTarget: true };
  }

  async getReport(
    marketKey: MarketKey,
    targetRise: number,
    hbarUsd: number
  ): Promise<AttackCostReport> {
    const key = `${marketKey}:${targetRise.toFixed(3)}`;
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return hit.report;

    const c = HEDERA_MAINNET_CONTRACTS;
    let pool: VenueCost;
    if (marketKey === "hbar") {
      pool = await this.poolCost(c.usdcAddress, 6, 1, c.whbarAddress, 1500, targetRise, "SaucerSwap WHBAR/USDC pool");
    } else if (marketKey === "sauce") {
      // The cheaper of the two SAUCE pools an attacker could pump.
      const [direct, viaHbar] = await Promise.all([
        this.poolCost(c.usdcAddress, 6, 1, c.sauceAddress, 3000, targetRise, "SaucerSwap SAUCE/USDC pool"),
        this.poolCost(c.whbarAddress, 8, hbarUsd, c.sauceAddress, 3000, targetRise, "SaucerSwap SAUCE/WHBAR pool"),
      ]);
      const ok = [direct, viaHbar].filter((p) => p.reachedTarget);
      pool = ok.length > 0 ? ok.sort((a, b) => a.costUsd - b.costUsd)[0] : direct.costUsd > viaHbar.costUsd ? direct : viaHbar;
    } else {
      pool = await this.poolCost(c.whbarAddress, 8, hbarUsd, c.hbarxAddress, 1500, targetRise, "SaucerSwap HBARX/WHBAR pool");
    }

    // HBARX's oracle is HBAR spot x Stader's rate; the rate is not a market, so the books are HBAR's.
    const bookSet = BOOKS[marketKey === "sauce" ? "sauce" : "hbar"];
    const books = await Promise.all(
      bookSet.map(async ({ venue, load }) => {
        try {
          const r = bookCostToRise(await load(), targetRise);
          return { venue, costUsd: Math.round(r.costUsd), reachedTarget: r.reachedTarget };
        } catch {
          return { venue, costUsd: 0, reachedTarget: false };
        }
      })
    );

    const report: AttackCostReport = {
      marketKey,
      targetRisePct: Math.round(targetRise * 1000) / 10,
      totalCostUsd: pool.costUsd + books.reduce((s, b) => s + b.costUsd, 0),
      isLowerBound: !pool.reachedTarget || books.some((b) => !b.reachedTarget),
      pool,
      books,
      computedAt: new Date().toISOString(),
    };
    this.cache.set(key, { at: Date.now(), report });
    return report;
  }
}
