import { ethers } from "ethers";
import { HcsAuditRecord, MarketKey, ValuationDecision } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { EnsV2Adapter } from "../adapters/ensv2.js";
import { HcsPublisher, PublishedHcsMessage } from "../adapters/hcs.js";
import { MarketDataService } from "../adapters/marketData.js";
import { StrategyAgent } from "../adapters/strategyAgent.js";
import { evaluateLoanRequest } from "../math/valuation.js";
import { LoanStore } from "./loanStore.js";
import { CREDIT_TIER_LTV_ADJUST_BPS, CreditTier } from "../adapters/policy.js";

export interface UnderwriteExecutionResult {
  decision: ValuationDecision;
  hcsMessage: PublishedHcsMessage;
  onChainTxHash: string;
  ensMarketTxHash: string | null;
  ensAgentTxHash: string | null;
}

/**
 * Loop 1 — Autonomous AI Underwriting Engine (Bounded by Deterministic Safety Invariants).
 * 1. Reads live oracle + SaucerSwap V2/V3 exit telemetry.
 * 2. Computes deterministic safety envelope (min(oracle, exit), manipulation guard, capacity).
 * 3. Invokes AI Strategy Agent to decide strategy within the safety envelope.
 * 4. Publishes full decision + strategy + telemetry to HCS BEFORE any contract call.
 * 5. Executes LoanBook.approveLoan / rejectLoan (+ pauseMarket & ENSv2 status=paused on attack).
 * 6. Updates agent.ko-rema.eth track record on ENSv2 via scoped EAC role.
 */
export class UnderwritingLoop {
  private timer: NodeJS.Timeout | null = null;
  private processing = new Set<number>();
  /** When the loop last looked for new loan requests (ms since epoch). */
  lastCheckAt = 0;
  decidedCount = 0;
  private loansUnderwrittenCount = 0;
  private attacksBlockedCount = 0;

  constructor(
    private readonly config: AgentConfig,
    private readonly marketData: MarketDataService,
    private readonly hcs: HcsPublisher,
    private readonly ens: EnsV2Adapter,
    private readonly strategyAgent: StrategyAgent,
    private readonly loanStore: LoanStore
  ) {}

  async quoteRequest(
    marketKey: MarketKey,
    collateralAmount: number,
    requestedUsdc: number,
    borrower?: string
  ): Promise<ValuationDecision> {
    const state = await this.marketData.loadMarketState(marketKey, [collateralAmount]);
    const activeOpenDebtUsdc = await this.loanStore.fetchActiveDebtUsdc(marketKey);

    // Borrower credit lives on their ENS credit name (<addr>.borrowers.ko-rema.eth).
    let credit: { name: string; tier: CreditTier; adjustBps: number; loansRepaid: number; loansLiquidated: number } | null = null;
    if (borrower && ethers.isAddress(borrower)) {
      try {
        const c = await this.ens.readBorrowerCredit(borrower);
        credit = {
          name: c.name,
          tier: c.tier,
          adjustBps: CREDIT_TIER_LTV_ADJUST_BPS[c.tier] ?? 0,
          loansRepaid: c.loansRepaid,
          loansLiquidated: c.loansLiquidated,
        };
      } catch (err) {
        console.error("[ko-rema/loop1] borrower credit unavailable:", err);
      }
    }

    const deterministic = evaluateLoanRequest({
      marketKey,
      collateralSymbol: state.def.symbol,
      collateralAmount,
      requestedUsdc,
      oraclePriceUsd: state.oraclePriceUsd,
      marketPaused: state.paused,
      risk: {
        ...this.config.risk,
        hardCapUsdc: state.def.hardCapUsdc,
        liquidationThresholdBps: state.def.liquidationThresholdBps,
      },
      quoteV2AtSize: state.quoteV2AtSize,
      v3Bids: state.v3Bids,
      v2RouteDescription: state.v2RouteDescription,
      marketOpenDebtUsdc: activeOpenDebtUsdc,
      attackCostUsdc: state.attackCost?.totalCostUsd,
      creditLtvAdjustBps: credit?.adjustBps ?? 0,
    });
    if (credit) deterministic.borrowerCredit = credit;
    if (state.attackCost) {
      deterministic.attackCostUsdc = state.attackCost.totalCostUsd;
      deterministic.attackCostDetail = {
        targetRisePct: state.attackCost.targetRisePct,
        isLowerBound: state.attackCost.isLowerBound,
        venues: [state.attackCost.pool, ...state.attackCost.books].map((v) => ({ venue: v.venue, costUsd: v.costUsd })),
      };
    }

    const strategy = await this.strategyAgent.decideStrategy({
      deterministic,
      telemetry: state.v3Telemetry,
      v2DepthUsdc: state.v2ReserveUsdc,
      activeOpenDebtUsdc,
      minLtvBps: this.config.risk.minLtvBps,
    });

    // Apply AI agent's bounded strategy decision (can tighten LTV or downsize further, never loosen)
    const finalApprovedUsdc = strategy.proposedApprovedUsdc;
    const finalAction =
      strategy.strategyAction === "CIRCUIT_BREAKER_PAUSE" ||
      strategy.strategyAction === "REJECT" ||
      finalApprovedUsdc <= 0
        ? "REJECT"
        : finalApprovedUsdc < requestedUsdc
          ? "DOWNSIZE_APPROVE"
          : "APPROVE";

    return {
      ...deterministic,
      effectiveLtvBps: strategy.proposedLtvBps,
      approvedUsdc: finalApprovedUsdc,
      action: finalAction,
      circuitBreakerTriggered:
        deterministic.circuitBreakerTriggered ||
        strategy.strategyAction === "CIRCUIT_BREAKER_PAUSE",
      strategy,
      explanation: strategy.reasoning,
    };
  }

  async processOnChainLoan(params: {
    loanId: number;
    borrower: string;
    marketKey: MarketKey;
    collateralAmount: number;
    requestedUsdc: number;
  }): Promise<UnderwriteExecutionResult> {
    const contract = this.loanStore.requireWritableContract();
    const state = await this.marketData.loadMarketState(params.marketKey, [params.collateralAmount]);
    const decision = await this.quoteRequest(
      params.marketKey,
      params.collateralAmount,
      params.requestedUsdc,
      params.borrower
    );

    const hcsRecord: HcsAuditRecord = {
      protocol: "ko-rema",
      version: "1.0",
      eventType: decision.circuitBreakerTriggered
        ? "CIRCUIT_BREAKER_TRIPPED"
        : "UNDERWRITE_DECISION",
      market: state.def.symbol,
      ensName: state.def.ensName,
      timestamp: new Date().toISOString(),
      loanId: params.loanId,
      borrower: params.borrower,
      payload: {
        action: decision.action,
        strategyAction: decision.strategy?.strategyAction,
        strategyModel: decision.strategy?.modelUsed,
        clampedByGuardrail: decision.strategy?.clampedByGuardrail ?? false,
        reasonCode: decision.reasonCode,
        collateralAmount: decision.collateralAmount,
        requestedUsdc: decision.requestedUsdc,
        approvedUsdc: decision.approvedUsdc,
        oraclePriceUsd: decision.oraclePriceUsd,
        oracleSource: state.oracleSource,
        exitQuoteSource: state.v2RouteDescription,
        oracleValueUsdc: decision.oracleValueUsdc,
        exitQuoteUsdc: decision.exitQuote.bestExitUsdc,
        exitVenue: decision.exitQuote.venue,
        spotDivergenceBps: decision.spotDivergenceBps,
        haircutBps: decision.haircutBps,
        effectiveLtvBps: decision.effectiveLtvBps,
        liquidationCapacityUsdc: decision.liquidationCapacityUsdc,
        orderbookTelemetry: state.v3Telemetry,
        manipulationFlagged: decision.manipulationFlagged,
      },
      rationale: decision.explanation || decision.reasonCode,
    };

    // Anchor decision + live numbers to Hedera Consensus Service BEFORE calling LoanBook
    const hcsMessage = await this.hcs.publish(state.def.hcsTopicId, hcsRecord);
    // One line per decision on the agent's own topic, so agent.ko-rema.eth has a readable track record.
    if (this.config.agentHcsTopicId) {
      await this.hcs
        .publish(this.config.agentHcsTopicId, {
          ...hcsRecord,
          payload: {
            action: decision.action,
            approvedUsdc: decision.approvedUsdc,
            requestedUsdc: decision.requestedUsdc,
            reasonCode: decision.reasonCode,
            marketRecord: hcsMessage.hcsRef,
          },
        })
        .catch((err) => console.error("[ko-rema/loop1] Agent topic publish failed:", err));
    }

    let onChainTxHash: string;
    let ensMarketTxHash: string | null = null;

    // The public ENS counters are read after the on-chain answer, so the borrower is not kept waiting on Sepolia.
    let prevLoans = this.loansUnderwrittenCount;
    let prevAttacks = this.attacksBlockedCount;
    const ensCounters = this.ens
      .readAgentIdentity(this.config.agentEnsName)
      .then((c) => ({ loans: Number(c.loansUnderwritten) || 0, attacks: Number(c.attacksBlocked) || 0 }))
      .catch(() => null);

    if (decision.circuitBreakerTriggered) {
      this.marketData.setPaused(params.marketKey, true);

      const rejTx = await contract.rejectLoan(
        params.loanId,
        decision.reasonCode,
        hcsMessage.hcsRef
      );
      await rejTx.wait();

      const pauseTx = await contract.pauseMarket(
        state.def.tokenAddress,
        decision.reasonCode,
        hcsMessage.hcsRef
      );
      const pauseRc = await pauseTx.wait();
      onChainTxHash = pauseRc?.hash ?? pauseTx.hash;

      // Immediately flip ENSv2 market subname status=paused (gates UI borrowing directly!)
      const ensRes = await this.ens.publishMarketRecords({
        ensName: state.def.ensName,
        loanbook: this.config.loanBookAddress,
        hcsTopic: state.def.hcsTopicId,
        haircut: `${(decision.haircutBps / 100).toFixed(2)}%`,
        maxLTV: "0%",
        capacity: `$${Math.round(decision.liquidationCapacityUsdc).toLocaleString("en-US")}`,
        status: "paused",
      });
      ensMarketTxHash = ensRes?.txHash ?? null;
    } else if (decision.action === "REJECT") {
      const tx = await contract.rejectLoan(
        params.loanId,
        decision.reasonCode,
        hcsMessage.hcsRef
      );
      const rc = await tx.wait();
      onChainTxHash = rc?.hash ?? tx.hash;
    } else {
      const approvedRaw = ethers.parseUnits(decision.approvedUsdc.toFixed(6), 6);
      const exitValRaw = ethers.parseUnits(decision.exitQuote.bestExitUsdc.toFixed(6), 6);
      const tx = await contract.approveLoan(
        params.loanId,
        approvedRaw,
        exitValRaw,
        decision.haircutBps,
        hcsMessage.hcsRef
      );
      const rc = await tx.wait();
      onChainTxHash = rc?.hash ?? tx.hash;
      // Open the borrower's ENS credit name (or update it) in the background.
      this.ens
        .recordBorrowerOutcome(params.borrower, "opened", params.loanId)
        .catch((err) => console.error("[ko-rema/loop1] credit name update failed:", err));
    }

    const counters = await ensCounters;
    if (counters) {
      prevLoans = Math.max(prevLoans, counters.loans);
      prevAttacks = Math.max(prevAttacks, counters.attacks);
    }
    if (decision.circuitBreakerTriggered) {
      this.attacksBlockedCount = prevAttacks + 1;
      this.loansUnderwrittenCount = prevLoans;
    } else if (decision.action !== "REJECT") {
      this.loansUnderwrittenCount = prevLoans + 1;
      this.attacksBlockedCount = prevAttacks;
    }

    // Update agent.ko-rema.eth ENSv2 track record via scoped EAC role
    const agentEnsRes = await this.ens.publishAgentIdentity({
      ensName: this.config.agentEnsName,
      hederaAccount: this.config.hederaAccountId,
      hcsTopic: this.config.agentHcsTopicId || state.def.hcsTopicId,
      loansUnderwritten: String(this.loansUnderwrittenCount),
      attacksBlocked: String(this.attacksBlockedCount),
      badDebtUsdc: "0.00",
      strategyModel: decision.strategy?.modelUsed || this.config.llmProvider,
    });

    return {
      decision,
      hcsMessage,
      onChainTxHash,
      ensMarketTxHash,
      ensAgentTxHash: agentEnsRes?.txHash ?? null,
    };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(async () => {
      if (!this.loanStore.isWritable()) return;
      try {
        const pending = await this.loanStore.fetchPendingLoans();
        this.lastCheckAt = Date.now();
        for (const loan of pending) {
          if (this.processing.has(loan.loanId)) continue;
          this.processing.add(loan.loanId);
          try {
            await this.processOnChainLoan({
              loanId: loan.loanId,
              borrower: loan.borrower,
              marketKey: loan.marketKey,
              collateralAmount: loan.collateralAmount,
              requestedUsdc: loan.requestedUsdc,
            });
            this.decidedCount++;
          } finally {
            this.processing.delete(loan.loanId);
          }
        }
      } catch (err) {
        console.error("[ko-rema/loop1] Underwriting poll error:", err);
      }
    }, this.config.underwritePollMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
