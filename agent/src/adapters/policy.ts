/**
 * Ko-Rema's rulebook, published on policy.ko-rema.eth.
 *
 * policy.ko-rema.eth points at its own PermissionedResolver where only the admin holds roles.
 * The agent key can read these numbers but cannot change them, so the agent's limits are set
 * by the humans who own the name, in public, and every change is an on-chain transaction.
 */

export type PolicySource = "ens" | "cached" | "defaults";

export interface KoRemaPolicy {
  /** Refuse and pause when oracle and real exit quote split by more than this (bps). */
  maxDivergenceBps: number;
  /** Largest slippage the agent accepts when it sells collateral (bps). */
  maxSlippageBps: number;
  /** Starting loan to value for a healthy market (bps). */
  baseLtvBps: number;
  /** Floor the loan to value can be cut to before the market stops lending (bps). */
  minLtvBps: number;
  /** A new loan must open at or above this health factor. */
  minOpeningHealth: number;
  /** Longest the agent may hold off liquidating into a suspected manipulated dump (minutes). */
  maxHoldMinutes: number;
  /** During a hold, the loan must stay at or above this health priced on the CEX reference. */
  holdMinCexHealth: number;
  /** Only hold when the attack would cost at least loan size / this factor. */
  attackCostSafetyFactor: number;
  /** Largest single loan in USDC. */
  perLoanCapUsdc: number;
  /** Plain words explanation (ko-rema.policy record). */
  policyText: string;
  source: PolicySource;
  /** ISO time the values were read from ENS (null for defaults). */
  readAt: string | null;
}

export type PolicyNumberKey = Exclude<keyof KoRemaPolicy, "policyText" | "source" | "readAt">;

export const POLICY_ENS_NAME_LABEL = "policy";

/** ENS text record key for every numeric policy field. */
export const POLICY_RECORD_KEYS: Record<PolicyNumberKey, string> = {
  maxDivergenceBps: "ko-rema.maxDivergenceBps",
  maxSlippageBps: "ko-rema.maxSlippageBps",
  baseLtvBps: "ko-rema.baseLtvBps",
  minLtvBps: "ko-rema.minLtvBps",
  minOpeningHealth: "ko-rema.minOpeningHealth",
  maxHoldMinutes: "ko-rema.maxHoldMinutes",
  holdMinCexHealth: "ko-rema.holdMinCexHealth",
  attackCostSafetyFactor: "ko-rema.attackCostSafetyFactor",
  perLoanCapUsdc: "ko-rema.perLoanCapUsdc",
};
export const POLICY_TEXT_KEY = "ko-rema.policy";

export const POLICY_NUMBER_FIELDS = Object.keys(POLICY_RECORD_KEYS) as PolicyNumberKey[];

/** Every key read from policy.ko-rema.eth, numeric fields first, then the text record. */
export const POLICY_ALL_KEYS: string[] = [
  ...POLICY_NUMBER_FIELDS.map((f) => POLICY_RECORD_KEYS[f]),
  POLICY_TEXT_KEY,
];

export const DEFAULT_POLICY_VALUES: Record<PolicyNumberKey, number> = {
  maxDivergenceBps: 1500,
  maxSlippageBps: 300,
  baseLtvBps: 7000,
  minLtvBps: 3500,
  minOpeningHealth: 1.25,
  maxHoldMinutes: 30,
  holdMinCexHealth: 1.05,
  attackCostSafetyFactor: 0.5,
  perLoanCapUsdc: 500,
};

export const DEFAULT_POLICY_TEXT = `# Ko-Rema rulebook

These limits bind the Ko-Rema lending agent. Only the owners of ko-rema.eth can change them. The agent's own key has no permission on this name. The agent applies them before it signs anything; on chain, the LoanBook contract itself enforces the per loan cap, that a loan never exceeds what was asked, and available liquidity.

- ko-rema.maxDivergenceBps (1500): if the oracle price and the real SaucerSwap sell quote differ by more than 15%, the agent refuses new loans and pauses the market.
- ko-rema.maxSlippageBps (300): the agent never sells collateral for more than 3% below the quote it just read.
- ko-rema.baseLtvBps (7000): a healthy market lends up to 70% of what the collateral really sells for.
- ko-rema.minLtvBps (3500): when liquidity gets thin the agent cuts the limit, but never below 35%. Below that it stops lending.
- ko-rema.minOpeningHealth (1.25): a new loan must start with a health factor of at least 1.25.
- ko-rema.maxHoldMinutes (30): when the SaucerSwap pool falls far below the exchanges, the agent may hold for up to 30 minutes instead of liquidating into a pool that may be manipulated. Holding is the default; the AI can choose to liquidate if it judges the move real.
- ko-rema.holdMinCexHealth (1.05): the agent only waits if the loan is still at least 1.05 healthy at the exchange reference price.
- ko-rema.attackCostSafetyFactor (0.5): total lending in a market stays under this share of what it would cost, right now, to buy the pool and every exchange book the oracle reads up to the point where a loan is worth more than its collateral.
- ko-rema.perLoanCapUsdc (500): no single loan is larger than 500 USDC.
`;

export const DEFAULT_POLICY: KoRemaPolicy = {
  ...DEFAULT_POLICY_VALUES,
  policyText: DEFAULT_POLICY_TEXT,
  source: "defaults",
  readAt: null,
};

/** String values written to ENS by scripts/setup-policy.ts. */
export function policyRecordEntries(
  values: Record<PolicyNumberKey, number> = DEFAULT_POLICY_VALUES,
  text: string = DEFAULT_POLICY_TEXT
): Array<[string, string]> {
  return [
    ...POLICY_NUMBER_FIELDS.map((f) => [POLICY_RECORD_KEYS[f], String(values[f])] as [string, string]),
    [POLICY_TEXT_KEY, text],
  ];
}

function parseNum(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const s = raw.trim();
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/**
 * Builds a policy from raw text values in POLICY_ALL_KEYS order. Missing or unparseable
 * fields fall back to `fallback` field by field.
 */
export function parsePolicyRecords(
  values: string[],
  fallback: KoRemaPolicy = DEFAULT_POLICY,
  source: PolicySource = "ens"
): KoRemaPolicy {
  const out: KoRemaPolicy = { ...fallback, source, readAt: new Date().toISOString() };
  POLICY_NUMBER_FIELDS.forEach((field, i) => {
    const n = parseNum(values[i]);
    if (n !== null && n >= 0) out[field] = n;
  });
  const text = values[POLICY_NUMBER_FIELDS.length];
  if (text && text.trim()) out.policyText = text;
  return out;
}

/** True when at least one numeric field was actually present on ENS. */
export function hasAnyPolicyRecord(values: string[]): boolean {
  return POLICY_NUMBER_FIELDS.some((_, i) => parseNum(values[i]) !== null);
}

/** Env style defaults (MAX_DIVERGENCE_BPS etc.) that a deployment may already set. */
export interface PolicyEnvDefaults {
  maxDivergenceBps?: number;
  maxSlippageBps?: number;
  baseLtvBps?: number;
  minLtvBps?: number;
  minOpeningHealth?: number;
  maxHoldMinutes?: number;
  holdMinCexHealth?: number;
  attackCostSafetyFactor?: number;
  perLoanCapUsdc?: number;
}

/**
 * Merges a policy over env defaults. Values from ENS (source "ens" or "cached") win over env;
 * when the policy is only built in defaults, env values win over the built in defaults.
 */
export function mergePolicyOverEnv(policy: KoRemaPolicy, env: PolicyEnvDefaults): KoRemaPolicy {
  const out: KoRemaPolicy = { ...policy };
  for (const field of POLICY_NUMBER_FIELDS) {
    const envValue = env[field];
    if (typeof envValue !== "number" || !Number.isFinite(envValue)) continue;
    if (policy.source === "defaults") out[field] = envValue;
  }
  return out;
}

/** Reads the env style defaults from process.env (same names the agent config already uses). */
export function policyEnvDefaultsFromProcess(env: NodeJS.ProcessEnv = process.env): PolicyEnvDefaults {
  const pick = (name: string): number | undefined => {
    const n = parseNum(env[name]);
    return n === null ? undefined : n;
  };
  return {
    maxDivergenceBps: pick("MAX_DIVERGENCE_BPS"),
    maxSlippageBps: pick("MAX_SLIPPAGE_BPS"),
    baseLtvBps: pick("BASE_LTV_BPS"),
    minLtvBps: pick("MIN_LTV_BPS"),
    minOpeningHealth: pick("MIN_OPENING_HEALTH"),
    maxHoldMinutes: pick("MAX_HOLD_MINUTES"),
    holdMinCexHealth: pick("HOLD_MIN_CEX_HEALTH"),
    attackCostSafetyFactor: pick("ATTACK_COST_SAFETY_FACTOR"),
    perLoanCapUsdc: pick("PER_LOAN_CAP_USDC"),
  };
}

// ---------------------------------------------------------------------------------------------
// Borrower credit (records on <label>.borrowers.ko-rema.eth)
// ---------------------------------------------------------------------------------------------

export type CreditTier = "new" | "good" | "strong" | "impaired";

/** Loan to value adjustment per tier, in bps. The caller still caps at the opening health ceiling. */
export const CREDIT_TIER_LTV_ADJUST_BPS: Record<CreditTier, number> = {
  strong: 300,
  good: 150,
  new: 0,
  impaired: -1500,
};

export const BORROWER_RECORD_KEYS = {
  loansRepaid: "ko-rema.loansRepaid",
  loansLiquidated: "ko-rema.loansLiquidated",
  lastLoan: "ko-rema.lastLoan",
  creditTier: "ko-rema.creditTier",
  updatedAt: "ko-rema.updatedAt",
  /** Last 3 closed outcomes, oldest first, e.g. "R,R,L" (needed for the impaired rule). */
  recent: "ko-rema.recentOutcomes",
} as const;

export type ClosedOutcome = "R" | "L";

/**
 * impaired: any liquidation in the last 3 closed loans
 * strong:   at least 3 repaid and 0 liquidated
 * good:     at least 1 repaid
 * new:      otherwise
 */
export function computeCreditTier(
  loansRepaid: number,
  loansLiquidated: number,
  recent: ClosedOutcome[]
): CreditTier {
  if (recent.slice(-3).includes("L")) return "impaired";
  if (loansRepaid >= 3 && loansLiquidated === 0) return "strong";
  if (loansRepaid >= 1) return "good";
  return "new";
}

export function parseRecentOutcomes(raw: string | undefined): ClosedOutcome[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toUpperCase())
    .filter((s): s is ClosedOutcome => s === "R" || s === "L")
    .slice(-3);
}

/** Label for a borrower credit name: first 10 hex chars of the address, lowercased, no 0x. */
export function borrowerLabel(address: string): string {
  const hex = address.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`Not an EVM address: ${address}`);
  return hex.slice(0, 10);
}
