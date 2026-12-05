import { describe, expect, it } from "vitest";
import {
  buildUnderwriteFacts,
  checkedReasoning,
  clampDefenseDecision,
  verifyAndClampStrategy,
} from "../src/adapters/strategyAgent.js";
import { evaluateLoanRequest } from "../src/math/valuation.js";

function makeAmmCurve(spotPriceUsd: number, reserveUsdc: number) {
  return (size: number) => {
    if (size <= 0) return 0;
    const dx = size * spotPriceUsd;
    return (reserveUsdc * dx) / (reserveUsdc + dx);
  };
}

const RISK = {
  maxDivergenceBps: 1500,
  maxSlippageBps: 300,
  baseLtvBps: 7000,
  minLtvBps: 3500,
  liquidationThresholdBps: 8200,
  hardCapUsdc: 500,
  minLoanUsdc: 5,
};

const TELEMETRY = {
  orderbookId: "HBARX-USDC",
  bidDepthUsdc: 1200,
  askDepthUsdc: 4800,
  bidAskSkew: -0.6,
  spreadBps: 140,
  recentTradeCount: 42,
  recentVolumeUsdc: 9500,
};

describe("two-sided manipulation guard", () => {
  it("pauses when the pool is pumped far above an independent oracle", () => {
    const d = evaluateLoanRequest({
      marketKey: "sauce",
      collateralSymbol: "SAUCE",
      collateralAmount: 10_000,
      requestedUsdc: 50,
      oraclePriceUsd: 0.0074,
      marketPaused: false,
      risk: RISK,
      quoteV2AtSize: (s: number) => s * 0.02,
      v3Bids: [],
    });
    expect(d.manipulationFlagged).toBe(true);
    expect(d.circuitBreakerTriggered).toBe(true);
    expect(d.approvedUsdc).toBe(0);
  });
});

describe("AI reasoning is checked against computed numbers", () => {
  const det = evaluateLoanRequest({
    marketKey: "hbarx",
    collateralSymbol: "HBARX",
    collateralAmount: 2000,
    requestedUsdc: 120,
    oraclePriceUsd: 0.118,
    marketPaused: false,
    risk: RISK,
    quoteV2AtSize: makeAmmCurve(0.116, 40_000),
    v3Bids: [],
  });
  const final = verifyAndClampStrategy(
    {
      strategyAction: "APPROVE",
      proposedLtvBps: det.effectiveLtvBps,
      proposedApprovedUsdc: det.approvedUsdc,
      exitVenuePreference: "combined",
      preemptiveUnwindPct: 0,
      reasoning: "",
    },
    { deterministic: det, telemetry: TELEMETRY, v2DepthUsdc: 40_000, activeOpenDebtUsdc: 0, minLtvBps: 3500 },
    "test"
  );
  const facts = buildUnderwriteFacts(det);

  it("replaces reasoning that quotes numbers the code never computed", () => {
    const out = checkedReasoning("Oracle value of $999.99 exceeds the max by 31%.", facts, det, final);
    expect(out).not.toContain("999.99");
    expect(out).toContain(`$${det.exitQuote.bestExitUsdc.toFixed(2)}`);
  });

  it("keeps reasoning whose numbers all come from the facts", () => {
    const good = `Requested $${det.requestedUsdc.toFixed(2)} on a thin book.`;
    expect(checkedReasoning(good, facts, det, final)).toBe(good);
  });
});

describe("defense decision guardrails", () => {
  const ctx = {
    loanId: 7,
    symbol: "HBARX",
    health: 0.9,
    warningHealth: 1.15,
    collateralAmount: 1000,
    debtUsdc: 80,
    exitValueUsdc: 88,
    minChunks: 3,
    facts: [],
    quoteLadder: [],
    telemetry: TELEMETRY,
  };

  it("forces a chunked liquidation below health 1 even if the model says HOLD", () => {
    const d = clampDefenseDecision({ action: "HOLD", reasoning: "wait" }, ctx, "test");
    expect(d.action).toBe("CHUNKED_LIQUIDATION");
    expect(d.sellTokens).toBe(1000);
    expect(d.chunkCount).toBeGreaterThanOrEqual(3);
    expect(d.clampedByGuardrail).toBe(true);
  });

  it("caps an early partial unwind at 50% in the warning band", () => {
    const d = clampDefenseDecision({ action: "PARTIAL_UNWIND", unwindPct: 80 }, { ...ctx, health: 1.08 }, "test");
    expect(d.action).toBe("PARTIAL_UNWIND");
    expect(d.sellTokens).toBe(500);
  });

  it("lets the model hold in the warning band", () => {
    const d = clampDefenseDecision({ action: "HOLD" }, { ...ctx, health: 1.1 }, "test");
    expect(d.action).toBe("HOLD");
    expect(d.sellTokens).toBe(0);
  });
});
