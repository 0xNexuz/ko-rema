import * as dotenv from "dotenv";
import * as path from "path";
import {
  ENSV2_SEPOLIA_CONTRACTS,
  HEDERA_MAINNET_CONTRACTS,
  HEDERA_TESTNET_CONTRACTS,
  HederaNetwork,
  MarketKey,
} from "@ko-rema/shared";

dotenv.config({ path: path.resolve(process.cwd(), "../.env") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

export interface MarketDefinition {
  key: MarketKey;
  symbol: "HBARX" | "HBAR" | "SAUCE";
  tokenId: string;
  tokenAddress: `0x${string}`;
  decimals: number;
  ensName: string;
  hcsTopicId: string;
  hardCapUsdc: number;
  liquidationThresholdBps: number;
}

export interface AgentConfig {
  hederaNetwork: HederaNetwork;
  hederaRpcUrl: string;
  hederaMirrorUrl: string;
  hederaAccountId: string;
  hederaPrivateKey: string;
  loanBookAddress: string;
  mockOracleAddress: string;
  saucerSwapV2QuoterAddress: string;
  saucerSwapV2RouterAddress: string;
  saucerSwapV3OrderbookApi: string;
  ensNetwork: "sepolia" | "mainnet";
  ensRpcUrl: string;
  ensAgentPrivateKey: string;
  ensRootDomain: string;
  agentEnsName: string;
  agentHcsTopicId: string;
  ensUniversalResolverAddress: string;
  ensPermissionedResolverAddress: string;
  /** Optional; the adapter reads it from borrowers.<root> by name when empty. */
  ensCreditResolverAddress: string;
  ensUserRegistryAddress: string;
  llmProvider: "glm" | "gemini" | "openai";
  glmApiKey: string;
  glmModel: string;
  glmBaseUrl: string;
  geminiApiKey: string;
  geminiModel: string;
  openaiApiKey: string;
  openaiModel: string;
  apiPort: number;
  underwritePollMs: number;
  defensePollMs: number;
  risk: {
    maxDivergenceBps: number;
    maxSlippageBps: number;
    baseLtvBps: number;
    minLtvBps: number;
    liquidationThresholdBps: number;
    minLoanUsdc: number;
    /** From the ENS rulebook (policy.ko-rema.eth). */
    minOpeningHealth?: number;
    attackCostSafetyFactor?: number;
  };
  markets: Record<MarketKey, MarketDefinition>;
}

function numEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): AgentConfig {
  const hederaNetwork: HederaNetwork =
    process.env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet";
  const ensRootDomain = process.env.ENS_ROOT_DOMAIN || "ko-rema.eth";

  const defaults =
    hederaNetwork === "mainnet" ? HEDERA_MAINNET_CONTRACTS : HEDERA_TESTNET_CONTRACTS;

  return {
    hederaNetwork,
    hederaRpcUrl: process.env.HEDERA_RPC_URL || defaults.rpcUrl,
    hederaMirrorUrl: process.env.HEDERA_MIRROR_URL || defaults.mirrorNodeUrl,
    hederaAccountId: process.env.HEDERA_ACCOUNT_ID || "",
    hederaPrivateKey: process.env.HEDERA_PRIVATE_KEY || "",
    loanBookAddress: process.env.LOANBOOK_ADDRESS || "",
    mockOracleAddress: process.env.MOCK_ORACLE_ADDRESS || "",
    saucerSwapV2QuoterAddress:
      process.env.SAUCERSWAP_V2_QUOTER_ADDRESS ||
      HEDERA_MAINNET_CONTRACTS.saucerSwapV2QuoterAddress,
    saucerSwapV2RouterAddress:
      process.env.SAUCERSWAP_V2_ROUTER_ADDRESS ||
      HEDERA_MAINNET_CONTRACTS.saucerSwapV2RouterAddress,
    saucerSwapV3OrderbookApi:
      process.env.SAUCERSWAP_V3_ORDERBOOK_API || defaults.saucerSwapV3OrderbookApi,
    ensNetwork: process.env.ENS_NETWORK === "mainnet" ? "mainnet" : "sepolia",
    ensRpcUrl: process.env.ENS_RPC_URL || "https://rpc.sepolia.org",
    ensAgentPrivateKey: process.env.ENS_AGENT_PRIVATE_KEY || "",
    ensRootDomain,
    agentEnsName: `agent.${ensRootDomain}`,
    agentHcsTopicId: process.env.HCS_TOPIC_AGENT || "",
    ensUniversalResolverAddress:
      process.env.ENS_UNIVERSAL_RESOLVER_ADDRESS || ENSV2_SEPOLIA_CONTRACTS.universalResolver,
    ensPermissionedResolverAddress: process.env.ENS_PERMISSIONED_RESOLVER_ADDRESS || "",
    ensCreditResolverAddress: process.env.ENS_CREDIT_RESOLVER_ADDRESS || "",
    ensUserRegistryAddress: process.env.ENS_USER_REGISTRY_ADDRESS || "",
    llmProvider:
      process.env.LLM_PROVIDER === "openai"
        ? "openai"
        : process.env.LLM_PROVIDER === "gemini"
          ? "gemini"
          : "glm",
    glmApiKey: process.env.GLM_API_KEY || "",
    glmModel: process.env.GLM_MODEL || "glm-4.5-flash",
    glmBaseUrl:
      process.env.GLM_BASE_URL || "https://api.z.ai/api/paas/v4/chat/completions",
    geminiApiKey: process.env.GEMINI_API_KEY || "",
    geminiModel: process.env.GEMINI_MODEL || "gemini-2.5-flash",
    openaiApiKey: process.env.OPENAI_API_KEY || "",
    openaiModel: process.env.OPENAI_MODEL || "gpt-4o-mini",
    apiPort: numEnv("PORT", numEnv("AGENT_API_PORT", 4000)),
    underwritePollMs: numEnv("UNDERWRITE_POLL_MS", 5000),
    defensePollMs: numEnv("DEFENSE_POLL_MS", 60000),
    risk: {
      maxDivergenceBps: numEnv("MAX_DIVERGENCE_BPS", 1500),
      maxSlippageBps: numEnv("MAX_SLIPPAGE_BPS", 300),
      baseLtvBps: numEnv("BASE_LTV_BPS", 7000),
      minLtvBps: numEnv("MIN_LTV_BPS", 3500),
      liquidationThresholdBps: numEnv("LIQUIDATION_THRESHOLD_BPS", 8200),
      minLoanUsdc: numEnv("MIN_LOAN_USDC", 5),
    },
    markets: {
      hbarx: {
        key: "hbarx",
        symbol: "HBARX",
        tokenId: HEDERA_MAINNET_CONTRACTS.hbarxTokenId,
        tokenAddress:
          (process.env.HBARX_EVM_ADDRESS as `0x${string}`) ||
          HEDERA_MAINNET_CONTRACTS.hbarxAddress,
        decimals: HEDERA_MAINNET_CONTRACTS.hbarxDecimals,
        ensName: `hbarx.${ensRootDomain}`,
        hcsTopicId: process.env.HCS_TOPIC_HBARX || "",
        hardCapUsdc: hederaNetwork === "mainnet" ? 25 : 500,
        liquidationThresholdBps: 8200,
      },
      hbar: {
        key: "hbar",
        symbol: "HBAR",
        tokenId: HEDERA_MAINNET_CONTRACTS.whbarTokenId,
        tokenAddress:
          (process.env.WHBAR_EVM_ADDRESS as `0x${string}`) ||
          HEDERA_MAINNET_CONTRACTS.whbarAddress,
        decimals: HEDERA_MAINNET_CONTRACTS.whbarDecimals,
        ensName: `hbar.${ensRootDomain}`,
        hcsTopicId: process.env.HCS_TOPIC_HBAR || "",
        hardCapUsdc: hederaNetwork === "mainnet" ? 25 : 500,
        liquidationThresholdBps: 8500,
      },
      sauce: {
        key: "sauce",
        symbol: "SAUCE",
        tokenId: HEDERA_MAINNET_CONTRACTS.sauceTokenId,
        tokenAddress:
          (process.env.SAUCE_EVM_ADDRESS as `0x${string}`) ||
          HEDERA_MAINNET_CONTRACTS.sauceAddress,
        decimals: HEDERA_MAINNET_CONTRACTS.sauceDecimals,
        ensName: `sauce.${ensRootDomain}`,
        hcsTopicId: process.env.HCS_TOPIC_SAUCE || "",
        hardCapUsdc: hederaNetwork === "mainnet" ? 25 : 500,
        liquidationThresholdBps: 7800,
      },
    },
  };
}
