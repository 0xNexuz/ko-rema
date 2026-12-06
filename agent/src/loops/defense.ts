import { ethers } from "ethers";
import { MarketKey, MarketSnapshot } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { EnsV2Adapter } from "../adapters/ensv2.js";
import { HcsPublisher } from "../adapters/hcs.js";
import { LiveMarketState, MarketDataService } from "../adapters/marketData.js";
import { clampDefenseDecision, DefenseDecision, StrategyAgent } from "../adapters/strategyAgent.js";
import {
  computeExitHealthFactor,
  computeExitQuote,
  computeLiquidationCapacityUsdc,
} from "../math/valuation.js";
import { LoanStore, OnChainLoan } from "./loanStore.js";
import { assessDefense, HoldPolicy, WARNING_HEALTH } from "./defenseContext.js";
import { replaySetupInProgress } from "../api/demoActions.js";

export interface DefenseCycleReport {
  timestamp: string;
  marketsChecked: MarketSnapshot[];
  ensUpdates: Array<{ ensName: string; updatedKeys: string[]; txHash: string }>;
  warningsIssued: number[];
  defenseDecisions: Array<{ loanId: number; decision: DefenseDecision }>;
  liquidationsExecuted: Array<{
    loanId: number;
    chunks: number;
    collateralSold: number;
    txHashes: string[];
  }>;
  circuitBreakersTripped: string[];
  circuitBreakersReset: string[];
}

interface PublishedRiskBaseline {
  status: string;
  haircutBps: number;
  maxLtvBps: number;
  capacityUsdc: number;
  loanbook: string;
  hcsTopic: string;
  publishedAt: number;
}

// ENS writes cost Sepolia gas and are mirrored nowhere else, so only real regime changes are published.
const ENS_HAIRCUT_DEADBAND_BPS = 200; // 2%
const ENS_LTV_DEADBAND_BPS = 300; // 3%
const ENS_CAPACITY_DEADBAND_RATIO = 0.25; // 25%
const ENS_MIN_INTERVAL_MS = 15 * 60_000; // at most one non-status update per market per 15 min

export { WARNING_HEALTH };

const MOCK_ROUTER_ABI = [
  "function setRate(address tokenIn, uint256 usdcPerUnitE8, uint256 slippageBps)",
  "function usdcPerUnitE8(address) view returns (uint256)",
];

function parsePercentToBps(raw: string): number {
  const n = Number(String(raw).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function parseUsdNumber(raw: string): number {
  const n = Number(String(raw).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Loop 2: watches every market and every open loan.
 * - Pauses a market when the oracle and the real sell price split, and resumes it when they agree again.
 * - Publishes ENSv2 risk records on regime changes only.
 * - For loans whose exit health drops into the warning band, asks the AI to HOLD, unwind part early,
 *   or liquidate in N chunks, clamps that inside the guardrails, and executes it on LoanBook.
 */
export class DefenseLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** When the loop last finished checking every market and open loan (ms since epoch). */
  lastCycleAt = 0;
  private readonly ensBaselines = new Map<MarketKey, PublishedRiskBaseline>();
  private readonly lastDefenseAt = new Map<number, number>();
  private readonly holdStartedAt = new Map<number, number>();
  private readonly lastStatus = new Map<number, string>();
  private statusPrimed = false;
  private policyOverrides: Partial<{ maxHoldMinutes: number; holdMinCexHealth: number; maxDivergenceBps: number }> = {};

  constructor(
    private readonly config: AgentConfig,
    private readonly marketData: MarketDataService,
    private readonly hcs: HcsPublisher,
    private readonly ens: EnsV2Adapter,
    private readonly loanStore: LoanStore,
    private readonly strategyAgent?: StrategyAgent
  ) {}

  private shouldPublishEnsUpdate(
    prev: PublishedRiskBaseline | undefined,
    next: PublishedRiskBaseline
  ): boolean {
    if (!prev) return true;
    if (prev.status !== next.status) return true;
    if (prev.loanbook.toLowerCase() !== next.loanbook.toLowerCase()) return true;
    if (prev.hcsTopic !== next.hcsTopic) return true;
    if (Date.now() - prev.publishedAt < ENS_MIN_INTERVAL_MS) return false;
    if (Math.abs(next.haircutBps - prev.haircutBps) >= ENS_HAIRCUT_DEADBAND_BPS) return true;
    if (Math.abs(next.maxLtvBps - prev.maxLtvBps) >= ENS_LTV_DEADBAND_BPS) return true;
    const denom = Math.max(prev.capacityUsdc, 1);
    return Math.abs(next.capacityUsdc - prev.capacityUsdc) / denom >= ENS_CAPACITY_DEADBAND_RATIO;
  }

  async runCycle(): Promise<DefenseCycleReport> {
    const report: DefenseCycleReport = {
      timestamp: new Date().toISOString(),
      marketsChecked: [],
      ensUpdates: [],
      warningsIssued: [],
      defenseDecisions: [],
      liquidationsExecuted: [],
      circuitBreakersTripped: [],
      circuitBreakersReset: [],
    };

    const marketKeys: MarketKey[] = ["hbarx", "hbar", "sauce"];
    const limit = this.config.risk.maxDivergenceBps;

    for (const key of marketKeys) {
      let state: LiveMarketState;
      try {
        state = await this.marketData.loadMarketState(key);
      } catch (err) {
        console.error(`[ko-rema/loop2] ${key} market data unavailable this cycle:`, err);
        continue;
      }
      report.marketsChecked.push(state.snapshot);
      const writable = this.loanStore.isWritable();

      // Circuit breaker: oracle and real sell price split apart.
      if (
        writable &&
        state.snapshot.spotDivergenceBps > limit &&
        !state.paused &&
        !(key === "sauce" && replaySetupInProgress())
      ) {
        this.marketData.setPaused(key, true);
        state.snapshot.status = "paused";
        report.circuitBreakersTripped.push(state.def.symbol);

        const hcsMsg = await this.hcs.publish(state.def.hcsTopicId, {
          protocol: "ko-rema",
          version: "1.0",
          eventType: "CIRCUIT_BREAKER_TRIPPED",
          market: state.def.symbol,
          ensName: state.def.ensName,
          timestamp: new Date().toISOString(),
          payload: {
            oraclePriceUsd: state.snapshot.oraclePriceUsd,
            oracleSource: state.oracleSource,
            exitPriceUsd: state.snapshot.exitPriceUsd,
            spotDivergenceBps: state.snapshot.spotDivergenceBps,
            thresholdBps: limit,
          },
          rationale: `Circuit breaker tripped for ${state.def.symbol}: oracle and real sell price differ by ${state.snapshot.spotDivergenceBps > 100_000 ? "over 1,000" : (state.snapshot.spotDivergenceBps / 100).toFixed(2)}% (limit ${(limit / 100).toFixed(2)}%). Market paused.`,
        });
        const tx = await this.loanStore
          .requireWritableContract()
          .pauseMarket(state.def.tokenAddress, `DIVERGENCE_${state.snapshot.spotDivergenceBps}_BPS`, hcsMsg.hcsRef);
        await tx.wait();
      }

      // Reset: paused, no replay running, and the two prices agree again (well inside the limit).
      if (
        writable &&
        state.paused &&
        !state.oracleReplayActive &&
        state.snapshot.spotDivergenceBps < limit / 2
      ) {
        const hcsMsg = await this.hcs.publish(state.def.hcsTopicId, {
          protocol: "ko-rema",
          version: "1.0",
          eventType: "CIRCUIT_BREAKER_RESET",
          market: state.def.symbol,
          ensName: state.def.ensName,
          timestamp: new Date().toISOString(),
          payload: {
            oraclePriceUsd: state.snapshot.oraclePriceUsd,
            oracleSource: state.oracleSource,
            exitPriceUsd: state.snapshot.exitPriceUsd,
            spotDivergenceBps: state.snapshot.spotDivergenceBps,
          },
          rationale: `${state.def.symbol} oracle and real sell price agree again (gap ${(state.snapshot.spotDivergenceBps / 100).toFixed(2)}%). Market resumed.`,
        });
        const tx = await this.loanStore
          .requireWritableContract()
          .unpauseMarket(state.def.tokenAddress, "PRICES_AGREE_AGAIN", hcsMsg.hcsRef);
        await tx.wait();
        this.marketData.setPaused(key, false);
        state.snapshot.status = "active";
        report.circuitBreakersReset.push(state.def.symbol);
      }

      if (this.ens.isWritable()) {
        await this.maybePublishEns(key, state, report).catch((err) =>
          console.error(`[ko-rema/loop2] ENS publish failed for ${key}:`, err)
        );
      }
    }

    await this.trackOutcomes().catch((err) => console.error("[ko-rema/loop2] outcome tracking failed:", err));

    if (this.loanStore.isWritable()) {
      const activeLoans = await this.loanStore.fetchActiveLoans();
      for (const loan of activeLoans) {
        try {
          await this.defendLoan(loan, report);
        } catch (err) {
          console.error(`[ko-rema/loop2] Defense failed for loan #${loan.loanId}:`, err);
        }
      }
    }

    return report;
  }

  /** Writes repaid / liquidated outcomes to each borrower's ENS credit name when a loan closes. */
  private async trackOutcomes(): Promise<void> {
    if (!this.ens.isWritable() || !this.loanStore.isReadable()) return;
    const loans = await this.loanStore.fetchAllLoans();
    for (const loan of loans) {
      const prev = this.lastStatus.get(loan.loanId);
      this.lastStatus.set(loan.loanId, loan.status);
      if (!this.statusPrimed || prev !== "ACTIVE") continue;
      if (loan.status === "REPAID" || loan.status === "LIQUIDATED") {
        const outcome = loan.status === "REPAID" ? "repaid" : "liquidated";
        await this.ens
          .recordBorrowerOutcome(loan.borrower, outcome, loan.loanId)
          .catch((err) => console.error(`[ko-rema/loop2] credit update for loan #${loan.loanId} failed:`, err));
      }
    }
    this.statusPrimed = true;
  }

  private async maybePublishEns(
    key: MarketKey,
    state: LiveMarketState,
    report: DefenseCycleReport
  ): Promise<void> {
    if (!this.ensBaselines.has(key)) {
      try {
        const onChain = await this.ens.readMarketRecords(state.def.ensName);
        this.ensBaselines.set(key, {
          status: onChain.status,
          haircutBps: parsePercentToBps(onChain.haircut),
          maxLtvBps: parsePercentToBps(onChain.maxLTV),
          capacityUsdc: parseUsdNumber(onChain.capacity),
          loanbook: onChain.loanbook,
          hcsTopic: onChain.hcsTopic,
          publishedAt: Date.now(),
        });
      } catch {
        // No baseline yet: the first publish establishes it.
      }
    }

    const next: PublishedRiskBaseline = {
      status: state.snapshot.status,
      haircutBps: state.snapshot.haircutBps,
      maxLtvBps: state.snapshot.status === "paused" ? 0 : state.snapshot.maxLtvBps,
      capacityUsdc: Math.round(state.snapshot.liquidationCapacityUsdc),
      loanbook: this.config.loanBookAddress,
      hcsTopic: state.def.hcsTopicId,
      publishedAt: Date.now(),
    };
    const prev = this.ensBaselines.get(key);
    if (!this.shouldPublishEnsUpdate(prev, next)) return;

    const ensRes = await this.ens.publishMarketRecords({
      ensName: state.def.ensName,
      loanbook: next.loanbook,
      hcsTopic: next.hcsTopic,
      haircut: `${(next.haircutBps / 100).toFixed(2)}%`,
      maxLTV: next.status === "paused" ? "0%" : `${(next.maxLtvBps / 100).toFixed(1)}%`,
      capacity: `$${next.capacityUsdc.toLocaleString("en-US")}`,
      status: next.status as MarketSnapshot["status"],
    });
    this.ensBaselines.set(key, next);
    if (!ensRes) return;

    report.ensUpdates.push({
      ensName: ensRes.ensName,
      updatedKeys: ensRes.updatedKeys,
      txHash: ensRes.txHash,
    });

    // HCS gets an entry only when the market's status changes; routine risk refreshes live on ENS alone.
    if (!prev || prev.status !== next.status) {
      await this.hcs.publish(state.def.hcsTopicId, {
        protocol: "ko-rema",
        version: "1.0",
        eventType: "ENS_RECORD_UPDATED",
        market: state.def.symbol,
        ensName: state.def.ensName,
        timestamp: new Date().toISOString(),
        payload: { updatedKeys: ensRes.updatedKeys, records: ensRes.records, txHash: ensRes.txHash },
        rationale: `${state.def.ensName} status is now ${ensRes.records.status} (haircut ${ensRes.records.haircut}, max LTV ${ensRes.records.maxLTV}).`,
      });
    }
  }

  holdPolicy(): HoldPolicy {
    return {
      maxHoldMinutes: this.policyOverrides.maxHoldMinutes ?? 30,
      holdMinCexHealth: this.policyOverrides.holdMinCexHealth ?? 1.05,
      minPoolDiscountBps: this.policyOverrides.maxDivergenceBps ?? this.config.risk.maxDivergenceBps,
      maxSlippageBps: this.config.risk.maxSlippageBps,
    };
  }

  /** Values read from the ENS rulebook (policy.ko-rema.eth) override the env defaults. */
  setPolicyOverrides(p: Partial<{ maxHoldMinutes: number; holdMinCexHealth: number; maxDivergenceBps: number }>) {
    this.policyOverrides = { ...this.policyOverrides, ...p };
  }

  private async defendLoan(loan: OnChainLoan, report: DefenseCycleReport): Promise<void> {
    const state = await this.marketData.loadMarketState(loan.marketKey, [loan.collateralAmount]);
    const { health, ctx } = assessDefense(state, loan, this.holdPolicy(), this.holdStartedAt.get(loan.loanId));
    if (health >= WARNING_HEALTH) {
      this.holdStartedAt.delete(loan.loanId);
      return;
    }

    // Do not re-ask the model about the same loan every cycle while it is above 1.
    const last = this.lastDefenseAt.get(loan.loanId) ?? 0;
    if (health >= 1 && Date.now() - last < 10 * 60_000) return;
    // While holding through a suspected dump, re-check every 3 minutes.
    if (health < 1 && this.holdStartedAt.has(loan.loanId) && Date.now() - last < 3 * 60_000) return;
    this.lastDefenseAt.set(loan.loanId, Date.now());

    report.warningsIssued.push(loan.loanId);
    const exitQuote = { bestExitUsdc: ctx.exitValueUsdc };

    const decision = this.strategyAgent
      ? await this.strategyAgent.decideDefense(ctx)
      : clampDefenseDecision({}, ctx, "rules-only");
    report.defenseDecisions.push({ loanId: loan.loanId, decision });

    const decisionMsg = await this.hcs.publish(state.def.hcsTopicId, {
      protocol: "ko-rema",
      version: "1.0",
      eventType: "DEFENSE_DECISION",
      market: state.def.symbol,
      ensName: state.def.ensName,
      timestamp: new Date().toISOString(),
      loanId: loan.loanId,
      borrower: loan.borrower,
      payload: {
        exitHealthFactor: health,
        exchangeHealthFactor: ctx.cexHealth,
        poolBelowExchangeBps: ctx.poolDiscountBps,
        holdAllowed: ctx.holdAllowed,
        exitValueUsdc: exitQuote.bestExitUsdc,
        totalDebtUsdc: loan.totalDebtUsdc,
        action: decision.action,
        sellTokens: decision.sellTokens,
        chunkCount: decision.chunkCount,
        model: decision.modelUsed,
        clampedByGuardrail: decision.clampedByGuardrail,
        guardrailNote: decision.guardrailNote,
      },
      rationale: decision.reasoning,
    });
    if (this.config.agentHcsTopicId) {
      await this.hcs
        .publish(this.config.agentHcsTopicId, {
          protocol: "ko-rema",
          version: "1.0",
          eventType: "DEFENSE_DECISION",
          market: state.def.symbol,
          ensName: this.config.agentEnsName,
          timestamp: new Date().toISOString(),
          loanId: loan.loanId,
          payload: { action: decision.action, chunkCount: decision.chunkCount, marketRecord: decisionMsg.hcsRef },
          rationale: decision.reasoning,
        })
        .catch(() => undefined);
    }

    if (decision.action === "HOLD" || decision.sellTokens <= 0) {
      if (health < 1 && !this.holdStartedAt.has(loan.loanId)) this.holdStartedAt.set(loan.loanId, Date.now());
      return;
    }
    this.holdStartedAt.delete(loan.loanId);
    const liq = await this.executeChunkedSale(loan, state, decision.sellTokens, decision.chunkCount);
    report.liquidationsExecuted.push(liq);
  }

  /**
   * On testnet the LoanBook sells through a stand-in router (our collateral tokens are testnet
   * mocks with no SaucerSwap pool). Before each chunk the router's fill price is set to the real
   * mainnet QuoterV2 price for that exact chunk, so the testnet fill matches what SaucerSwap would pay.
   */
  private async syncTestnetRouterToQuote(
    state: LiveMarketState,
    chunkTokens: number,
    chunkUsdc: number
  ): Promise<void> {
    if (this.config.hederaNetwork !== "testnet" || chunkTokens <= 0) return;
    const contract = this.loanStore.requireWritableContract();
    const routerAddr: string = await contract.swapRouter();
    const runner = contract.runner as ethers.Signer;
    const router = new ethers.Contract(routerAddr, MOCK_ROUTER_ABI, runner);
    try {
      await router.usdcPerUnitE8(state.def.tokenAddress);
    } catch {
      return; // a real router: nothing to sync
    }
    const pricePerToken = chunkUsdc / chunkTokens;
    const usdcPerUnitE8 = BigInt(
      Math.floor(pricePerToken * 1e6 * Math.pow(10, 8 - state.def.decimals))
    );
    if (usdcPerUnitE8 <= 0n) return;
    await (await router.setRate(state.def.tokenAddress, usdcPerUnitE8, 0)).wait();
  }

  private async executeChunkedSale(
    loan: OnChainLoan,
    state: LiveMarketState,
    totalTokens: number,
    chunkCount: number
  ) {
    const contract = this.loanStore.requireWritableContract();
    const n = Math.max(1, chunkCount);
    const base = Math.floor((totalTokens / n) * 10_000) / 10_000;
    const chunks = Array.from({ length: n }, (_, i) =>
      i === n - 1 ? Math.round((totalTokens - base * (n - 1)) * 10_000) / 10_000 : base
    );

    let remaining = loan.collateralAmount;
    let sold = 0;
    const txHashes: string[] = [];

    for (let i = 0; i < chunks.length; i++) {
      const sellSize = Math.min(chunks[i], remaining);
      if (sellSize <= 0) break;
      // Fresh real quote for this exact chunk.
      const fresh = await this.marketData.loadMarketState(loan.marketKey, [sellSize]);
      const quote = computeExitQuote(fresh.quoteV2AtSize, fresh.v3Bids, sellSize, fresh.v2RouteDescription);
      const v2Out = fresh.quoteV2AtSize(sellSize);
      const minOutUsdc = Math.max(0.01, v2Out * (1 - this.config.risk.maxSlippageBps / 10_000));

      await this.syncTestnetRouterToQuote(fresh, sellSize, v2Out);

      const hcsMsg = await this.hcs.publish(state.def.hcsTopicId, {
        protocol: "ko-rema",
        version: "1.0",
        eventType: "LIQUIDATION_CHUNK",
        market: state.def.symbol,
        ensName: state.def.ensName,
        timestamp: new Date().toISOString(),
        loanId: loan.loanId,
        borrower: loan.borrower,
        payload: {
          chunkIndex: i + 1,
          totalPlannedChunks: chunks.length,
          collateralChunk: sellSize,
          quotedUsdcOut: Math.round(v2Out * 100) / 100,
          bestVenueUsdcOut: quote.bestExitUsdc,
          minUsdcOut: Math.round(minOutUsdc * 100) / 100,
          quoteRoute: fresh.v2RouteDescription,
        },
        rationale: `Selling chunk ${i + 1}/${chunks.length} (${sellSize} ${state.def.symbol}) at the live SaucerSwap quote $${v2Out.toFixed(2)}, minimum $${minOutUsdc.toFixed(2)}.`,
      });

      const chunkRaw = ethers.parseUnits(sellSize.toFixed(Math.min(state.def.decimals, 6)), state.def.decimals);
      const minOutRaw = ethers.parseUnits(minOutUsdc.toFixed(6), 6);
      const tx = await contract.liquidateChunk(loan.loanId, chunkRaw, minOutRaw, state.v2SwapPathHex, hcsMsg.hcsRef);
      const rc = await tx.wait();
      txHashes.push(rc?.hash ?? tx.hash);

      remaining = Math.max(0, remaining - sellSize);
      sold += sellSize;
      const updated = await contract.getLoan(loan.loanId);
      if (Number(updated.status) !== 2) break;
    }

    return {
      loanId: loan.loanId,
      chunks: txHashes.length,
      collateralSold: Math.round(sold * 10_000) / 10_000,
      txHashes,
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      if (this.running) return;
      this.running = true;
      try {
        await this.runCycle();
        this.lastCycleAt = Date.now();
      } catch (err) {
        console.error("[ko-rema/loop2] Defense cycle error:", err);
      } finally {
        this.running = false;
      }
    }, this.config.defensePollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
