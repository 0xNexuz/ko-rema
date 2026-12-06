export type HederaNetwork = "mainnet" | "testnet";

export type MarketKey = "hbarx" | "hbar" | "sauce";

export type MarketStatus = "active" | "tightened" | "paused";

export type UnderwriteAction = "APPROVE" | "DOWNSIZE_APPROVE" | "REJECT";

export type AgentStrategyAction =
  | "APPROVE"
  | "PROACTIVE_TIGHTEN_LTV"
  | "DOWNSIZE_APPROVE"
  | "PREEMPTIVE_PARTIAL_UNWIND"
  | "ROUTE_V2_V3_SPLIT"
  | "CIRCUIT_BREAKER_PAUSE"
  | "REJECT";

export type LoanStatus = "NONE" | "PENDING" | "ACTIVE" | "REPAID" | "LIQUIDATED" | "REJECTED";

/**
 * Converts a Hedera 0.0.<num> entity ID into its 20-byte long-zero EVM address.
 */
export function entityIdToEvmAddress(entityId: string): `0x${string}` {
  const parts = entityId.trim().split(".");
  if (parts.length !== 3) {
    throw new Error(`Invalid Hedera entity ID: ${entityId}`);
  }
  const shard = BigInt(parts[0]);
  const realm = BigInt(parts[1]);
  const num = BigInt(parts[2]);
  const packed = (shard << 128n) | (realm << 64n) | num;
  return `0x${packed.toString(16).padStart(40, "0")}`;
}

export const HEDERA_MAINNET_CONTRACTS = {
  htsPrecompile: "0x0000000000000000000000000000000000000167" as const,
  usdcTokenId: "0.0.456858",
  usdcAddress: entityIdToEvmAddress("0.0.456858"),
  usdcDecimals: 6,
  whbarTokenId: "0.0.1456986",
  whbarAddress: entityIdToEvmAddress("0.0.1456986"),
  whbarDecimals: 8,
  hbarxTokenId: "0.0.834116",
  hbarxAddress: entityIdToEvmAddress("0.0.834116"),
  hbarxDecimals: 8,
  sauceTokenId: "0.0.731861",
  sauceAddress: entityIdToEvmAddress("0.0.731861"),
  sauceDecimals: 6,
  saucerSwapV2QuoterId: "0.0.3949424",
  saucerSwapV2QuoterAddress: entityIdToEvmAddress("0.0.3949424"),
  saucerSwapV2RouterId: "0.0.3949434",
  saucerSwapV2RouterAddress: entityIdToEvmAddress("0.0.3949434"),
  saucerSwapV3OrderbookApi: "https://orderbook-api.saucerswap.finance",
  mirrorNodeUrl: "https://mainnet-public.mirrornode.hedera.com",
  rpcUrl: "https://mainnet.hashio.io/api",
  chainId: 295,
} as const;

export const HEDERA_TESTNET_CONTRACTS = {
  htsPrecompile: "0x0000000000000000000000000000000000000167" as const,
  saucerSwapV3OrderbookApi: "https://testnet-orderbook-api.saucerswap.finance",
  mirrorNodeUrl: "https://testnet.mirrornode.hedera.com",
  rpcUrl: "https://testnet.hashio.io/api",
  chainId: 296,
} as const;

/**
 * Canonical ENSv2 Sepolia testnet deployment addresses (Chain ID 11155111).
 */
export const ENSV2_SEPOLIA_CONTRACTS = {
  chainId: 11155111,
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe" as const,
  verifiableFactory: "0xDa70306C98E97eCe36F997a21368e53298572991" as const,
  permissionedResolverImpl: "0x115eb53F0c60696633855F90b138178Fb40b2b2C" as const,
  roleSetAddress: 1n,
  roleSetText: 16n,
} as const;

export const ENS_MARKET_RECORD_KEYS = [
  "loanbook",
  "hcsTopic",
  "haircut",
  "maxLTV",
  "capacity",
  "status",
] as const;

export const ENS_AGENT_RECORD_KEYS = [
  "hederaAccount",
  "hcsTopic",
  "loansUnderwritten",
  "attacksBlocked",
  "badDebtUsdc",
  "strategyModel",
] as const;

/**
 * Real write time, stored on chain next to the market and agent records. The agent writes it in the
 * same multicall as any changed record, so readers show when the records last changed.
 */
export const ENS_UPDATED_AT_KEY = "ko-rema.updatedAt" as const;

export type EnsMarketRecordKey = (typeof ENS_MARKET_RECORD_KEYS)[number];
export type EnsAgentRecordKey = (typeof ENS_AGENT_RECORD_KEYS)[number];

export interface MarketEnsRecords {
  ensName: string;
  loanbook: string;
  hcsTopic: string;
  haircut: string;
  maxLTV: string;
  capacity: string;
  status: MarketStatus;
  updatedAt?: string;
}

export interface AgentEnsIdentity {
  ensName: string;
  hederaAccount: string;
  hcsTopic: string;
  loansUnderwritten: string;
  attacksBlocked: string;
  badDebtUsdc: string;
  strategyModel: string;
  updatedAt?: string;
}

export interface OrderbookTelemetry {
  orderbookId: string | null;
  bidDepthUsdc: number;
  askDepthUsdc: number;
  bidAskSkew: number; // (bids - asks) / (bids + asks), range [-1, +1]
  spreadBps: number;
  recentTradeCount: number;
  recentVolumeUsdc: number;
}

export interface ExitQuoteBreakdown {
  venue: "saucerswap_v2" | "saucerswap_v3" | "combined";
  v2OutputUsdc: number;
  v3OutputUsdc: number;
  bestExitUsdc: number;
  effectiveExitPriceUsd: number;
  priceImpactBps: number;
  routeDescription: string;
}

export interface AgentStrategyProposal {
  strategyAction: AgentStrategyAction;
  proposedLtvBps: number;
  proposedApprovedUsdc: number;
  exitVenuePreference: "saucerswap_v2" | "saucerswap_v3" | "combined";
  preemptiveUnwindPct: number;
  reasoning: string;
  modelUsed: string;
  clampedByGuardrail: boolean;
  guardrailNote?: string;
}

export interface ValuationDecision {
  marketKey: MarketKey;
  collateralSymbol: string;
  collateralAmount: number;
  requestedUsdc: number;
  oraclePriceUsd: number;
  oracleValueUsdc: number;
  exitQuote: ExitQuoteBreakdown;
  collateralValueUsdc: number;
  haircutBps: number;
  spotDivergenceBps: number;
  effectiveLtvBps: number;
  liquidationCapacityUsdc: number;
  maxLoanUsdc: number;
  approvedUsdc: number;
  action: UnderwriteAction;
  manipulationFlagged: boolean;
  circuitBreakerTriggered: boolean;
  recommendedChunks: number[];
  reasonCode: string;
  strategy?: AgentStrategyProposal;
  explanation?: string;
  /** Live cost to fake this collateral's price (oracle books + pool) to the break-even point. */
  attackCostUsdc?: number;
  attackCostDetail?: { targetRisePct: number; isLowerBound: boolean; venues: Array<{ venue: string; costUsd: number }> };
  /** The borrower's ENS credit name and what it did to their LTV. */
  borrowerCredit?: { name: string; tier: string; adjustBps: number; loansRepaid: number; loansLiquidated: number };
}

export type HcsEventType =
  | "UNDERWRITE_DECISION"
  | "AI_STRATEGY_ADJUSTMENT"
  | "MARKET_REPRICED"
  | "HEALTH_WARNING"
  | "LIQUIDATION_CHUNK"
  | "CIRCUIT_BREAKER_TRIPPED"
  | "CIRCUIT_BREAKER_RESET"
  | "ENS_RECORD_UPDATED"
  | "DEFENSE_DECISION"
  | "ATTACK_REPLAY_STARTED"
  | "SCENARIO_RUN";

export interface HcsAuditRecord {
  protocol: "ko-rema";
  version: "1.0";
  eventType: HcsEventType;
  market: string;
  ensName: string;
  timestamp: string;
  loanId?: number;
  borrower?: string;
  payload: Record<string, unknown>;
  rationale: string;
}

export interface MarketSnapshot {
  key: MarketKey;
  symbol: string;
  tokenId: string;
  tokenAddress: string;
  decimals: number;
  ensName: string;
  hcsTopicId: string;
  status: MarketStatus;
  oraclePriceUsd: number;
  /** Where the oracle price came from (independent feed, or the testnet replay feed). */
  oracleSource?: string;
  exitPriceUsd: number;
  /** The real quote route the exit price comes from. */
  exitQuoteSource?: string;
  haircutBps: number;
  spotDivergenceBps: number;
  maxLtvBps: number;
  liquidationCapacityUsdc: number;
  maxLoanCapUsdc: number;
  v2DepthUsdc: number;
  v3BidDepthUsdc: number;
  /** Live cost to fake this market's price (oracle books + pool) to the break-even point. */
  attackCostUsd?: number;
  /** True when an order book ran out before the target: the real cost is higher. */
  attackCostIsLowerBound?: boolean;
  orderbookTelemetry: OrderbookTelemetry;
  updatedAt: string;
}

export interface EnrichedPosition {
  loanId: number;
  borrower: string;
  marketKey: MarketKey;
  collateralSymbol: string;
  collateralToken: string;
  collateralAmount: number;
  principalUsdc: number;
  accruedInterestUsdc: number;
  totalDebtUsdc: number;
  oracleValueUsdc: number;
  exitValueUsdc: number;
  haircutBps: number;
  exitHealthFactor: number;
  oracleHealthFactor: number;
  status: LoanStatus;
  hcsRef: string;
  openedAt: number;
}
