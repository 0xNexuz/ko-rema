import { OrderbookTelemetry } from "@ko-rema/shared";
import { OrderbookLevel } from "../math/valuation.js";

export interface V3OrderbookMarket {
  id: string;
  baseSymbol: string;
  quoteSymbol: string;
  baseAddress?: string;
  quoteAddress?: string;
}

export interface LiveV3OrderbookSnapshot {
  bids: OrderbookLevel[];
  asks: OrderbookLevel[];
  telemetry: OrderbookTelemetry;
}

export class SaucerSwapV3Adapter {
  constructor(private readonly baseUrl: string) {}

  async listBooks(): Promise<V3OrderbookMarket[]> {
    const res = await fetch(`${this.baseUrl}/books`, {
      signal: AbortSignal.timeout(6000),
    });
    if (!res.ok) {
      throw new Error(`SaucerSwap V3 /books returned HTTP ${res.status}`);
    }
    const data = (await res.json()) as unknown;
    if (!Array.isArray(data)) return [];
    return data.map((item: Record<string, unknown>) => ({
      id: String(item.id ?? item.orderbookId ?? ""),
      baseSymbol: String(item.baseSymbol ?? item.baseTokenSymbol ?? ""),
      quoteSymbol: String(item.quoteSymbol ?? item.quoteTokenSymbol ?? ""),
      baseAddress: item.baseTokenAddress ? String(item.baseTokenAddress) : undefined,
      quoteAddress: item.quoteTokenAddress ? String(item.quoteTokenAddress) : undefined,
    }));
  }

  async fetchOrderbookSnapshot(symbol: string): Promise<LiveV3OrderbookSnapshot> {
    let books: V3OrderbookMarket[] = [];
    try {
      books = await this.listBooks();
    } catch {
      return {
        bids: [],
        asks: [],
        telemetry: {
          orderbookId: null,
          bidDepthUsdc: 0,
          askDepthUsdc: 0,
          bidAskSkew: 0,
          spreadBps: 0,
          recentTradeCount: 0,
          recentVolumeUsdc: 0,
        },
      };
    }

    const matched = books.find(
      (b) =>
        b.baseSymbol.toUpperCase() === symbol.toUpperCase() &&
        b.quoteSymbol.toUpperCase().includes("USDC")
    );

    if (!matched || !matched.id) {
      return {
        bids: [],
        asks: [],
        telemetry: {
          orderbookId: null,
          bidDepthUsdc: 0,
          askDepthUsdc: 0,
          bidAskSkew: 0,
          spreadBps: 0,
          recentTradeCount: 0,
          recentVolumeUsdc: 0,
        },
      };
    }

    const [depthRes, tradesRes] = await Promise.all([
      fetch(`${this.baseUrl}/depth/${encodeURIComponent(matched.id)}`, {
        signal: AbortSignal.timeout(6000),
      }).catch(() => null),
      fetch(`${this.baseUrl}/trades/${encodeURIComponent(matched.id)}`, {
        signal: AbortSignal.timeout(6000),
      }).catch(() => null),
    ]);

    const parseLevels = (raw: unknown): OrderbookLevel[] => {
      if (!Array.isArray(raw)) return [];
      return raw
        .map((level) => {
          if (Array.isArray(level)) {
            return { priceUsd: Number(level[0]), sizeTokens: Number(level[1]) };
          }
          const obj = level as Record<string, unknown>;
          return {
            priceUsd: Number(obj.price ?? 0),
            sizeTokens: Number(obj.size ?? obj.quantity ?? 0),
          };
        })
        .filter(
          (l) =>
            Number.isFinite(l.priceUsd) &&
            Number.isFinite(l.sizeTokens) &&
            l.priceUsd > 0 &&
            l.sizeTokens > 0
        );
    };

    let bids: OrderbookLevel[] = [];
    let asks: OrderbookLevel[] = [];
    if (depthRes && depthRes.ok) {
      const depthJson = (await depthRes.json()) as { bids?: unknown; asks?: unknown };
      bids = parseLevels(depthJson.bids).sort((a, b) => b.priceUsd - a.priceUsd);
      asks = parseLevels(depthJson.asks).sort((a, b) => a.priceUsd - b.priceUsd);
    }

    let recentTradeCount = 0;
    let recentVolumeUsdc = 0;
    if (tradesRes && tradesRes.ok) {
      const tradesJson = (await tradesRes.json()) as unknown;
      if (Array.isArray(tradesJson)) {
        recentTradeCount = tradesJson.length;
        for (const t of tradesJson) {
          const obj = t as Record<string, unknown>;
          const p = Number(obj.price ?? 0);
          const q = Number(obj.size ?? obj.quantity ?? obj.amount ?? 0);
          if (Number.isFinite(p) && Number.isFinite(q) && p > 0 && q > 0) {
            recentVolumeUsdc += p * q;
          }
        }
      }
    }

    const bidDepthUsdc = bids.reduce((s, l) => s + l.priceUsd * l.sizeTokens, 0);
    const askDepthUsdc = asks.reduce((s, l) => s + l.priceUsd * l.sizeTokens, 0);
    const totalDepth = bidDepthUsdc + askDepthUsdc;
    const bidAskSkew =
      totalDepth > 0 ? Math.round(((bidDepthUsdc - askDepthUsdc) / totalDepth) * 1000) / 1000 : 0;

    const topBid = bids[0]?.priceUsd ?? 0;
    const topAsk = asks[0]?.priceUsd ?? 0;
    const spreadBps =
      topBid > 0 && topAsk > topBid ? Math.round(((topAsk - topBid) / topAsk) * 10_000) : 0;

    return {
      bids,
      asks,
      telemetry: {
        orderbookId: matched.id,
        bidDepthUsdc: Math.round(bidDepthUsdc * 100) / 100,
        askDepthUsdc: Math.round(askDepthUsdc * 100) / 100,
        bidAskSkew,
        spreadBps,
        recentTradeCount,
        recentVolumeUsdc: Math.round(recentVolumeUsdc * 100) / 100,
      },
    };
  }
}
