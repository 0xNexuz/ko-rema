import { ethers } from "ethers";
import { MarketKey, MarketSnapshot } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { EnsV2Adapter } from "../adapters/ensv2.js";
import { HcsPublisher } from "../adapters/hcs.js";
import { MarketDataService } from "../adapters/marketData.js";
import {
  computeExitHealthFactor,
  computeExitQuote,
  computeLiquidationCapacityUsdc,
  planLiquidationChunks,
} from "../math/valuation.js";
import { LoanStore, OnChainLoan } from "./loanStore.js";

export interface DefenseCycleReport {
  timestamp: string;
  marketsChecked: MarketSnapshot[];
  ensUpdates: Array<{ ensName: string; updatedKeys: string[]; txHash: string }>;
  warningsIssued: number[];
  liquidationsExecuted: Array<{
    loanId: number;
    chunks: number;
    collateralSold: number;
    txHashes: string[];
  }>;
  circuitBreakersTripped: string[];
}

interface PublishedRiskBaseline {
  status: string;
  haircutBps: number;
  maxLtvBps: number;
  capacityUsdc: number;
  loanbook: string;
  hcsTopic: string;
}

const ENS_HAIRCUT_DEADBAND_BPS = 50; // 0.50%
const ENS_LTV_DEADBAND_BPS = 100; // 1.00%
const ENS_CAPACITY_DEADBAND_RATIO = 0.05; // 5%

function parsePercentToBps(raw: string): number {
  const n = Number(String(raw).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? Math.round(n * 100) : 0;
}

function parseUsdNumber(raw: string): number {
  const n = Number(String(raw).replace(/[^0-9.\-]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

/**
 * Loop 2 — Continuous Market Defense, Live ENSv2 Publishing & Chunked Liquidation.
 */
export class DefenseLoop {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly ensBaselines = new Map<MarketKey, PublishedRiskBaseline>();

  constructor(
    private readonly config: AgentConfig,
    private readonly marketData: MarketDataService,
    private readonly hcs: HcsPublisher,
    private readonly ens: EnsV2Adapter,
    private readonly loanStore: LoanStore
  ) {}

  private shouldPublishEnsUpdate(
    prev: PublishedRiskBaseline | undefined,
    next: PublishedRiskBaseline
  ): boolean {
    if (!prev) return true;
    if (prev.status !== next.status) return true;
    if (prev.loanbook.toLowerCase() !== next.loanbook.toLowerCase()) return true;
    if (prev.hcsTopic !== next.hcsTopic) return true;
    if (Math.abs(next.haircutBps - prev.haircutBps) >= ENS_HAIRCUT_DEADBAND_BPS) return true;
    if (Math.abs(next.maxLtvBps - prev.maxLtvBps) >= ENS_LTV_DEADBAND_BPS) return true;
    const denom = Math.max(prev.capacityUsdc, 1);
    if (Math.abs(next.capacityUsdc - prev.capacityUsdc) / denom >= ENS_CAPACITY_DEADBAND_RATIO) {
      return true;
    }
    return false;
  }

  async runCycle(): Promise<DefenseCycleReport> {
    const report: DefenseCycleReport = {
      timestamp: new Date().toISOString(),
      marketsChecked: [],
      ensUpdates: [],
      warningsIssued: [],
      liquidationsExecuted: [],
      circuitBreakersTripped: [],
    };

    const marketKeys: MarketKey[] = ["hbarx", "hbar", "sauce"];

    for (const key of marketKeys) {
      const state = await this.marketData.loadMarketState(key);
      report.marketsChecked.push(state.snapshot);

      // D5: Circuit breaker on spot oracle-vs-exit divergence spike
      if (state.snapshot.spotDivergenceBps > this.config.risk.maxDivergenceBps && !state.paused) {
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
            exitPriceUsd: state.snapshot.exitPriceUsd,
            spotDivergenceBps: state.snapshot.spotDivergenceBps,
            thresholdBps: this.config.risk.maxDivergenceBps,
          },
          rationale: `Circuit breaker tripped for ${state.def.symbol}: oracle-vs-exit spot divergence reached ${(state.snapshot.spotDivergenceBps / 100).toFixed(2)}% (limit ${(this.config.risk.maxDivergenceBps / 100).toFixed(2)}%). Market paused.`,
        });

        const contract = this.loanStore.requireWritableContract();
        const tx = await contract.pauseMarket(
          state.def.tokenAddress,
          `DIVERGENCE_${state.snapshot.spotDivergenceBps}_BPS`,
          hcsMsg.hcsRef
        );
        await tx.wait();
      }

      // D2: Publish updated ENSv2 risk records ONLY on meaningful regime shifts (deadband prevents gas/HCS spam)
      if (this.ens.isWritable()) {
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
            });
          } catch {
            // If first read fails, allow publish to establish baseline
          }
        }

        const effectiveLtvBps = state.snapshot.status === "paused" ? 0 : state.snapshot.maxLtvBps;
        const nextBaseline: PublishedRiskBaseline = {
          status: state.snapshot.status,
          haircutBps: state.snapshot.haircutBps,
          maxLtvBps: effectiveLtvBps,
          capacityUsdc: Math.round(state.snapshot.liquidationCapacityUsdc),
          loanbook: this.config.loanBookAddress,
          hcsTopic: state.def.hcsTopicId,
        };

        if (this.shouldPublishEnsUpdate(this.ensBaselines.get(key), nextBaseline)) {
          const ensRes = await this.ens.publishMarketRecords({
            ensName: state.def.ensName,
            loanbook: nextBaseline.loanbook,
            hcsTopic: nextBaseline.hcsTopic,
            haircut: `${(nextBaseline.haircutBps / 100).toFixed(2)}%`,
            maxLTV:
              nextBaseline.status === "paused"
                ? "0%"
                : `${(nextBaseline.maxLtvBps / 100).toFixed(1)}%`,
            capacity: `$${nextBaseline.capacityUsdc.toLocaleString("en-US")}`,
            status: state.snapshot.status,
          });

          this.ensBaselines.set(key, nextBaseline);

          if (ensRes) {
            report.ensUpdates.push({
              ensName: ensRes.ensName,
              updatedKeys: ensRes.updatedKeys,
              txHash: ensRes.txHash,
            });
            await this.hcs.publish(state.def.hcsTopicId, {
              protocol: "ko-rema",
              version: "1.0",
              eventType: "ENS_RECORD_UPDATED",
              market: state.def.symbol,
              ensName: state.def.ensName,
              timestamp: new Date().toISOString(),
              payload: {
                updatedKeys: ensRes.updatedKeys,
                records: ensRes.records,
                txHash: ensRes.txHash,
              },
              rationale: `Published live ENSv2 risk records to ${state.def.ensName} (${ensRes.updatedKeys.join(", ")}): haircut=${ensRes.records.haircut}, maxLTV=${ensRes.records.maxLTV}, capacity=${ensRes.records.capacity}, status=${ensRes.records.status}.`,
            });
          }
        }
      }
    }

    // D1 / D3 / D4: Reprice active on-chain positions & liquidate underwater loans in chunks
    if (this.loanStore.isWritable()) {
      const activeLoans = await this.loanStore.fetchActiveLoans();
      for (const loan of activeLoans) {
        const state = await this.marketData.loadMarketState(loan.marketKey);
        const exitQuote = computeExitQuote(
          state.quoteV2AtSize,
          state.v3Bids,
          loan.collateralAmount,
          state.v2RouteDescription
        );
        const health = computeExitHealthFactor(
          exitQuote.bestExitUsdc,
          loan.totalDebtUsdc,
          state.def.liquidationThresholdBps
        );

        if (health < 1.0) {
          report.warningsIssued.push(loan.loanId);

          await this.hcs.publish(state.def.hcsTopicId, {
            protocol: "ko-rema",
            version: "1.0",
            eventType: "HEALTH_WARNING",
            market: state.def.symbol,
            ensName: state.def.ensName,
            timestamp: new Date().toISOString(),
            loanId: loan.loanId,
            borrower: loan.borrower,
            payload: {
              exitHealthFactor: health,
              exitValueUsdc: exitQuote.bestExitUsdc,
              totalDebtUsdc: loan.totalDebtUsdc,
              collateralAmount: loan.collateralAmount,
            },
            rationale: `Loan #${loan.loanId} exit-based health dropped to ${health.toFixed(3)} (< 1.000). Real SaucerSwap exit value $${exitQuote.bestExitUsdc.toFixed(2)} vs $${loan.totalDebtUsdc.toFixed(2)} debt — executing chunked liquidation.`,
          });

          const liq = await this.executeChunkedLiquidation(loan, state);
          report.liquidationsExecuted.push(liq);
        }
      }
    }

    return report;
  }

  private async executeChunkedLiquidation(
    loan: OnChainLoan,
    state: Awaited<ReturnType<MarketDataService["loadMarketState"]>>
  ) {
    const contract = this.loanStore.requireWritableContract();
    const cap = computeLiquidationCapacityUsdc(
      state.quoteV2AtSize,
      state.v3Bids,
      this.config.risk.maxSlippageBps,
      loan.collateralAmount
    );

    const maxSingleChunk = Math.max(cap.maxCollateralTokens, loan.collateralAmount * 0.25);
    const chunks = planLiquidationChunks(loan.collateralAmount, maxSingleChunk);

    let remainingCollateral = loan.collateralAmount;
    let totalSold = 0;
    const txHashes: string[] = [];

    for (let i = 0; i < chunks.length; i++) {
      if (remainingCollateral <= 0) break;
      const sellSize = Math.min(chunks[i], remainingCollateral);
      const quote = computeExitQuote(
        state.quoteV2AtSize,
        state.v3Bids,
        sellSize,
        state.v2RouteDescription
      );
      const minOutUsdc = Math.max(
        0.01,
        quote.bestExitUsdc * (1 - this.config.risk.maxSlippageBps / 10_000)
      );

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
          expectedUsdcOut: quote.bestExitUsdc,
          minUsdcOut: Math.round(minOutUsdc * 100) / 100,
        },
        rationale: `Liquidating chunk ${i + 1}/${chunks.length} (${sellSize.toFixed(2)} ${state.def.symbol}) on SaucerSwap V2 within ${(this.config.risk.maxSlippageBps / 100).toFixed(1)}% slippage cap.`,
      });

      const chunkRaw = ethers.parseUnits(
        sellSize.toFixed(Math.min(state.def.decimals, 6)),
        state.def.decimals
      );
      const minOutRaw = ethers.parseUnits(minOutUsdc.toFixed(6), 6);
      const tx = await contract.liquidateChunk(
        loan.loanId,
        chunkRaw,
        minOutRaw,
        state.v2SwapPathHex,
        hcsMsg.hcsRef
      );
      const rc = await tx.wait();
      txHashes.push(rc?.hash ?? tx.hash);

      remainingCollateral = Math.max(0, remainingCollateral - sellSize);
      totalSold += sellSize;

      // Check if loan closed on-chain before submitting next chunk
      const updated = await contract.getLoan(loan.loanId);
      if (Number(updated.status) !== 2) break;
    }

    return {
      loanId: loan.loanId,
      chunks: txHashes.length,
      collateralSold: Math.round(totalSold * 100) / 100,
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
