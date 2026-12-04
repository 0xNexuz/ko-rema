import { MarketKey, MarketSnapshot, MarketStatus, OrderbookTelemetry } from "@ko-rema/shared";
import { AgentConfig, MarketDefinition } from "../config/env.js";
import {
  computeExitQuote,
  computeLiquidationCapacityUsdc,
  evaluateLoanRequest,
  OrderbookLevel,
} from "../math/valuation.js";
import { OracleAdapter } from "./oracle.js";
import { SaucerSwapV2Adapter } from "./saucerswapV2.js";
import { SaucerSwapV3Adapter } from "./saucerswapV3.js";

export interface LiveMarketState {
  def: MarketDefinition;
  paused: boolean;
  oraclePriceUsd: number;
  oracleSource: string;
  v2SpotPriceUsd: number;
  v2ReserveUsdc: number;
  v2RouteDescription: string;
  v2SwapPathHex: string;
  v3Bids: OrderbookLevel[];
  v3Telemetry: OrderbookTelemetry;
  quoteV2AtSize: (size: number) => number;
  snapshot: MarketSnapshot;
}

/**
 * Live Market Data Aggregator.
 * Combines real SaucerSwap V2 QuoterV2 calibrated curves, live SaucerSwap V3 Orderbook
 * depth/skew/trade-velocity telemetry, and real Oracle price feeds.
 * Zero hardcoded prices, zero fake reserves, zero synthetic bid ladders.
 */
export class MarketDataService {
  private readonly pausedMarkets = new Map<MarketKey, boolean>();

  constructor(
    private readonly config: AgentConfig,
    private readonly v2: SaucerSwapV2Adapter,
    private readonly v3: SaucerSwapV3Adapter,
    private readonly oracle: OracleAdapter
  ) {}

  setPaused(marketKey: MarketKey, paused: boolean): void {
    this.pausedMarkets.set(marketKey, paused);
  }

  isPaused(marketKey: MarketKey): boolean {
    return this.pausedMarkets.get(marketKey) ?? false;
  }

  async loadMarketState(marketKey: MarketKey): Promise<LiveMarketState> {
    const def = this.config.markets[marketKey];

    // Probe sizes tailored to token unit price (e.g. SAUCE has lower unit price than HBARX)
    const smallProbe = marketKey === "sauce" ? 1_000 : 100;
    const largeProbe = marketKey === "sauce" ? 250_000 : 25_000;

    const [oracleReading, v2Cal, v3Snap] = await Promise.all([
      this.oracle.getPrice(marketKey, def.tokenAddress),
      this.v2.calibrateLiveCurve(def.tokenAddress, def.decimals, smallProbe, largeProbe),
      this.v3.fetchOrderbookSnapshot(def.symbol),
    ]);

    const quoteV2AtSize = this.v2.buildAmmCurve(v2Cal);

    const referenceCollateral = marketKey === "sauce" ? 10_000 : 1_000;
    const sampleDecision = evaluateLoanRequest({
      marketKey,
      collateralSymbol: def.symbol,
      collateralAmount: referenceCollateral,
      requestedUsdc: 50,
      oraclePriceUsd: oracleReading.priceUsd,
      marketPaused: this.isPaused(marketKey),
      risk: {
        ...this.config.risk,
        hardCapUsdc: def.hardCapUsdc,
        liquidationThresholdBps: def.liquidationThresholdBps,
      },
      quoteV2AtSize,
      v3Bids: v3Snap.bids,
      v2RouteDescription: v2Cal.routeDescription,
    });

    const exitQuote = computeExitQuote(
      quoteV2AtSize,
      v3Snap.bids,
      referenceCollateral,
      v2Cal.routeDescription
    );
    const capacity = computeLiquidationCapacityUsdc(
      quoteV2AtSize,
      v3Snap.bids,
      this.config.risk.maxSlippageBps,
      referenceCollateral
    );

    const status: MarketStatus =
      this.isPaused(marketKey) || sampleDecision.manipulationFlagged
        ? "paused"
        : sampleDecision.effectiveLtvBps < this.config.risk.baseLtvBps - 300
          ? "tightened"
          : "active";

    const snapshot: MarketSnapshot = {
      key: def.key,
      symbol: def.symbol,
      tokenId: def.tokenId,
      tokenAddress: def.tokenAddress,
      decimals: def.decimals,
      ensName: def.ensName,
      hcsTopicId: def.hcsTopicId,
      status,
      oraclePriceUsd: oracleReading.priceUsd,
      exitPriceUsd: exitQuote.effectiveExitPriceUsd,
      haircutBps: sampleDecision.haircutBps,
      spotDivergenceBps: sampleDecision.spotDivergenceBps,
      maxLtvBps: sampleDecision.effectiveLtvBps,
      liquidationCapacityUsdc: capacity.capacityUsdc,
      maxLoanCapUsdc: def.hardCapUsdc,
      v2DepthUsdc: v2Cal.impliedReserveUsdc,
      v3BidDepthUsdc: v3Snap.telemetry.bidDepthUsdc,
      orderbookTelemetry: v3Snap.telemetry,
      updatedAt: new Date().toISOString(),
    };

    return {
      def,
      paused: this.isPaused(marketKey),
      oraclePriceUsd: oracleReading.priceUsd,
      oracleSource: oracleReading.source,
      v2SpotPriceUsd: v2Cal.spotPriceUsd,
      v2ReserveUsdc: v2Cal.impliedReserveUsdc,
      v2RouteDescription: v2Cal.routeDescription,
      v2SwapPathHex: v2Cal.swapPathHex,
      v3Bids: v3Snap.bids,
      v3Telemetry: v3Snap.telemetry,
      quoteV2AtSize,
      snapshot,
    };
  }
}
