import { describe, expect, it } from "vitest";
import {
  borrowerLabel,
  computeCreditTier,
  CREDIT_TIER_LTV_ADJUST_BPS,
  DEFAULT_POLICY,
  mergePolicyOverEnv,
  parsePolicyRecords,
  parseRecentOutcomes,
  POLICY_ALL_KEYS,
} from "../src/adapters/policy.js";

describe("policy", () => {
  it("parses ENS strings and falls back field by field", () => {
    const values = POLICY_ALL_KEYS.map(() => "");
    values[0] = "1200";
    values[4] = "1.3";
    values[8] = "abc";
    const p = parsePolicyRecords(values);
    expect(p.maxDivergenceBps).toBe(1200);
    expect(p.minOpeningHealth).toBe(1.3);
    expect(p.perLoanCapUsdc).toBe(DEFAULT_POLICY.perLoanCapUsdc);
    expect(p.source).toBe("ens");
  });

  it("env overrides only built in defaults, never ENS values", () => {
    expect(mergePolicyOverEnv(DEFAULT_POLICY, { maxDivergenceBps: 900 }).maxDivergenceBps).toBe(900);
    const fromEns = { ...DEFAULT_POLICY, source: "ens" as const };
    expect(mergePolicyOverEnv(fromEns, { maxDivergenceBps: 900 }).maxDivergenceBps).toBe(1500);
  });

  it("credit tiers", () => {
    expect(computeCreditTier(0, 0, [])).toBe("new");
    expect(computeCreditTier(1, 0, ["R"])).toBe("good");
    expect(computeCreditTier(3, 0, ["R", "R", "R"])).toBe("strong");
    expect(computeCreditTier(5, 1, ["L", "R", "R"])).toBe("impaired");
    expect(computeCreditTier(5, 1, ["R", "R", "R"])).toBe("good");
    expect(parseRecentOutcomes("R,L,R,R")).toEqual(["L", "R", "R"]);
    expect(CREDIT_TIER_LTV_ADJUST_BPS).toEqual({ strong: 300, good: 150, new: 0, impaired: -1500 });
  });

  it("borrower label is the first 10 hex chars", () => {
    expect(borrowerLabel("0xb2157a3d50501F45E32C3a435916C703F4C26B94")).toBe("b2157a3d50");
    expect(() => borrowerLabel("0x123")).toThrow();
  });
});
