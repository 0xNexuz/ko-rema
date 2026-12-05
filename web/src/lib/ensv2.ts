import { ethers } from "ethers";
import {
  AgentEnsIdentity,
  ENS_AGENT_RECORD_KEYS,
  ENS_MARKET_RECORD_KEYS,
  ENSIP10_TEXT_ABI,
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  MarketEnsRecords,
  MarketStatus,
} from "@ko-rema/shared";

const ENS_RPC_URL =
  process.env.NEXT_PUBLIC_ENS_RPC_URL || "https://ethereum-sepolia-rpc.publicnode.com";
const ENS_UNIVERSAL_RESOLVER =
  process.env.NEXT_PUBLIC_ENS_UNIVERSAL_RESOLVER || ENSV2_SEPOLIA_CONTRACTS.universalResolver;
export const ENS_ROOT_DOMAIN =
  process.env.NEXT_PUBLIC_ENS_ROOT_DOMAIN || "ko-rema.eth";

/**
 * Encodes an ENS name into DNS wire-format hex bytes (RFC 1035) for ENSv2 UniversalResolverV2.
 */
function dnsEncodeHex(name: string): `0x${string}` {
  const labels = name
    .trim()
    .toLowerCase()
    .split(".")
    .filter(Boolean);
  const chunks: number[] = [];
  for (const label of labels) {
    const bytes = new TextEncoder().encode(label);
    chunks.push(bytes.length, ...bytes);
  }
  chunks.push(0);
  return `0x${chunks.map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

function getEnsProvider(): ethers.JsonRpcProvider {
  const chainId = ENS_RPC_URL.includes("sepolia") ? 11155111 : 1;
  const net = ethers.Network.from(chainId);
  return new ethers.JsonRpcProvider(ENS_RPC_URL, net, {
    staticNetwork: net,
    batchMaxCount: 4,
  });
}

/**
 * Resolves text records strictly by name through the ENSv2 UniversalResolver.
 * The UniversalResolver walks root -> eth -> ko-rema.eth -> subregistry to find each
 * name's resolver, so no resolver address is configured or baked into the bundle.
 */
async function resolveTextKeysDirectly(
  ensName: string,
  keys: readonly string[]
): Promise<string[]> {
  const provider = getEnsProvider();
  const node = ethers.namehash(ensName);
  const dnsName = dnsEncodeHex(ensName);
  const textIface = new ethers.Interface(ENSIP10_TEXT_ABI);
  const universal = new ethers.Contract(
    ENS_UNIVERSAL_RESOLVER,
    ENSV2_UNIVERSAL_RESOLVER_ABI,
    provider
  );

  return Promise.all(
    keys.map(async (key) => {
      const calldata = textIface.encodeFunctionData("text", [node, key]);
      const [rawResult] = await universal.resolve(dnsName, calldata);
      if (!rawResult || rawResult === "0x") return "";
      const [decoded] = textIface.decodeFunctionResult("text", rawResult);
      return String(decoded);
    })
  );
}

/**
 * Direct client-side ENSv2 resolution (load-bearing discovery & circuit-breaker source of truth).
 * Resolves market parameters directly from Sepolia/Mainnet ENSv2 contracts without trusting
 * any centralized backend API.
 */
export async function resolveMarketFromEnsV2(ensName: string): Promise<MarketEnsRecords> {
  const values = await resolveTextKeysDirectly(ensName, ENS_MARKET_RECORD_KEYS);
  const [loanbook, hcsTopic, haircut, maxLTV, capacity, statusRaw] = values;
  const status: MarketStatus =
    statusRaw === "paused" || statusRaw === "tightened" ? statusRaw : "active";

  return {
    ensName,
    loanbook,
    hcsTopic,
    haircut,
    maxLTV,
    capacity,
    status,
    updatedAt: new Date().toISOString(),
  };
}

export async function resolveAgentFromEnsV2(
  ensName = `agent.${ENS_ROOT_DOMAIN}`
): Promise<AgentEnsIdentity> {
  const values = await resolveTextKeysDirectly(ensName, ENS_AGENT_RECORD_KEYS);
  const [hederaAccount, hcsTopic, loansUnderwritten, attacksBlocked, badDebtUsdc, strategyModel] =
    values;

  return {
    ensName,
    hederaAccount,
    hcsTopic,
    loansUnderwritten,
    attacksBlocked,
    badDebtUsdc,
    strategyModel,
    updatedAt: new Date().toISOString(),
  };
}

let agentApiPromise: Promise<string | null> | null = null;

/**
 * Discovers the agent's API by name: reads the ENSIP-26 `agent-endpoint[api]` record on
 * agent.<root>. Cached for the page's lifetime; null if ENS cannot be read.
 */
export function discoverAgentApiFromEns(): Promise<string | null> {
  if (!agentApiPromise) {
    agentApiPromise = resolveTextKeysDirectly(`agent.${ENS_ROOT_DOMAIN}`, ["agent-endpoint[api]"])
      .then(([url]) => (url && /^https?:\/\//.test(url) ? url.replace(/\/+$/, "") : null))
      .catch(() => null);
  }
  return agentApiPromise;
}
