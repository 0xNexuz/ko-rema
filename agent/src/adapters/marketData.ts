import { MarketKey, MarketSnapshot, MarketStatus, OrderbookTelemetry } from "@ko-rema/shared";
import { AgentConfig, MarketDefinition } from "../config/env.js";
import {
  computeExitQuote,
  computeLiquidationCapacityUsdc,
  evaluateLoanRequest,
  MIN_OPENING_HEALTH,
  OrderbookLevel,
} from "../math/valuation.js";
import { AttackCostReport, AttackCostService } from "./attackCost.js";
import { OracleAdapter } from "./oracle.js";
import { QuoteSample, SaucerSwapV2Adapter } from "./saucerswapV2.js";
import { SaucerSwapV3Adapter } from "./saucerswapV3.js";

export interface PauseReader {
  fetchMarketPaused(collateralToken: string): Promise<boolean | null>;
}

export interface LiveMarketState {
  def: MarketDefinition;
  paused: boolean;
  oraclePriceUsd: number;
  oracleSource: string;
  oracleReplayActive: boolean;
  v2SpotPriceUsd: number;
  v2ReserveUsdc: number;
  v2RouteDescription: string;
  /** Path passed to LoanBook.liquidateChunk on the deployment network. */
  v2SwapPathHex: string;
  v3Bids: OrderbookLevel[];
  v3Telemetry: OrderbookTelemetry;
  /** Real SaucerSwap QuoterV2 quotes this curve is built from (mainnet). */
  quoteSamples: QuoteSample[];
  /** Live cost to fake this market's price (oracle books + pool) to the break-even point. */
  attackCost: AttackCostReport | null;
  quoteV2AtSize: (size: number) => number;
  snapshot: MarketSnapshot;
}

/**
 * Live market state for one collateral market.
 * Oracle: an independent price (not SaucerSwap), or the testnet MockOracle only during an active replay.
 * Exit: real SaucerSwap QuoterV2 quotes on Hedera mainnet (ladder of sizes plus any exact sizes asked for),
 * combined with live SaucerSwap V3 orderbook bids.
 * Pause state: read from LoanBook on-chain, so it survives agent restarts.
 */
export class MarketDataService {
  private readonly pausedMarkets = new Map<MarketKey, boolean>();

  constructor(
    private readonly config: AgentConfig,
    private readonly v2: SaucerSwapV2Adapter,
    private readonly v3: SaucerSwapV3Adapter,
    private readonly oracle: OracleAdapter,
    private readonly pauseReader?: PauseReader,
    private readonly attackCostService?: AttackCostService
  ) {}

  /** Break-even inflation for a loan at this market's LTV ceiling: 1 / maxLTV - 1. */
  ltvCeilingBps(marketKey: MarketKey): number {
    const def = this.config.markets[marketKey];
    return Math.min(
      this.config.risk.baseLtvBps,
      Math.floor(def.liquidationThresholdBps / (this.config.risk.minOpeningHealth ?? MIN_OPENING_HEALTH))
    );
  }

  private async loadAttackCost(marketKey: MarketKey): Promise<AttackCostReport | null> {
    if (!this.attackCostService) return null;
    try {
      const hbar = await this.oracle.getIndependentPrice("hbar");
      const targetRise = 10_000 / this.ltvCeilingBps(marketKey) - 1;
      return await this.attackCostService.getReport(marketKey, targetRise, hbar.priceUsd);
    } catch (err) {
      console.error(`[ko-rema/attack-cost] ${marketKey} unavailable:`, err);
      return null;
    }
  }

  setPaused(marketKey: MarketKey, paused: boolean): void {
    this.pausedMarkets.set(marketKey, paused);
  }

  isPaused(marketKey: MarketKey): boolean {
    return this.pausedMarkets.get(marketKey) ?? false;
  }

  private async refreshPaused(marketKey: MarketKey, token: string): Promise<void> {
    if (!this.pauseReader) return;
    const onChain = await this.pauseReader.fetchMarketPaused(token);
    if (onChain !== null) this.pausedMarkets.set(marketKey, onChain);
  }

  /**
   * @param opts.cleanOracle read the independent exchange price even while an attack replay is
   *   writing to the testnet MockOracle (the scenario lab always starts from clean prices).
   */
  async loadMarketState(
    marketKey: MarketKey,
    exactSizes: number[] = [],
    opts: { cleanOracle?: boolean } = {}
  ): Promise<LiveMarketState> {
    const def = this.config.markets[marketKey];

    const [oracleReading, v2Cal, v3Snap, , attackCost] = await Promise.all([
      opts.cleanOracle
        ? this.oracle.getIndependentPrice(marketKey)
        : this.oracle.getPrice(marketKey, def.tokenAddress),
      this.v2.calibrateLiveMarket(marketKey, def.tokenAddress),
      this.v3.fetchOrderbookSnapshot(def.symbol),
      this.refreshPaused(marketKey, def.tokenAddress),
      this.loadAttackCost(marketKey),
    ]);

    const referenceCollateral = marketKey === "sauce" ? 10_000 : 1_000;
    const quoted = await this.v2.buildQuotedCurve(marketKey, v2Cal, [
      referenceCollateral,
      ...exactSizes,
    ]);
    const quoteV2AtSize = quoted.curve;
    const smallest = quoted.samples[0];
    const v2SpotPriceUsd = smallest ? smallest.usdcOut / smallest.size : v2Cal.spotPriceUsd;
    const bestRoute =
      quoted.samples.find((s) => Math.abs(s.size - referenceCollateral) < 1e-9)?.route ??
      smallest?.route ??
      v2Cal.routeDescription;
    const routeDescription = `${bestRoute} via QuoterV2`;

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
      v2RouteDescription: routeDescription,
      attackCostUsdc: attackCost?.totalCostUsd,
    });

    const exitQuote = computeExitQuote(quoteV2AtSize, v3Snap.bids, referenceCollateral, routeDescription);
    const capacity = computeLiquidationCapacityUsdc(
      quoteV2AtSize,
      v3Snap.bids,
      this.config.risk.maxSlippageBps,
      referenceCollateral
    );

    const status: MarketStatus =
      this.isPaused(marketKey) || sampleDecision.manipulationFlagged
        ? "paused"
        : sampleDecision.effectiveLtvBps <
            this.ltvCeilingBps(marketKey) - 300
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
      oracleSource: oracleReading.source,
      exitPriceUsd: exitQuote.effectiveExitPriceUsd,
      exitQuoteSource: routeDescription,
      haircutBps: sampleDecision.haircutBps,
      spotDivergenceBps: sampleDecision.spotDivergenceBps,
      maxLtvBps: sampleDecision.effectiveLtvBps,
      liquidationCapacityUsdc: capacity.capacityUsdc,
      maxLoanCapUsdc: def.hardCapUsdc,
      v2DepthUsdc: v2Cal.impliedReserveUsdc,
      v3BidDepthUsdc: v3Snap.telemetry.bidDepthUsdc,
      attackCostUsd: attackCost?.totalCostUsd,
      attackCostIsLowerBound: attackCost?.isLowerBound,
      orderbookTelemetry: v3Snap.telemetry,
      updatedAt: new Date().toISOString(),
    };

    return {
      def,
      paused: this.isPaused(marketKey),
      oraclePriceUsd: oracleReading.priceUsd,
      oracleSource: oracleReading.source,
      oracleReplayActive: oracleReading.replayActive,
      v2SpotPriceUsd,
      v2ReserveUsdc: v2Cal.impliedReserveUsdc,
      v2RouteDescription: routeDescription,
      v2SwapPathHex: v2Cal.swapPathHex,
      v3Bids: v3Snap.bids,
      v3Telemetry: v3Snap.telemetry,
      quoteSamples: quoted.samples,
      attackCost,
      quoteV2AtSize,
      snapshot,
    };
  }
}
