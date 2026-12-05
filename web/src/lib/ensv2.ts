import { ethers } from "ethers";
import {
  AgentEnsIdentity,
  ENS_AGENT_RECORD_KEYS,
  ENS_MARKET_RECORD_KEYS,
  ENSIP10_TEXT_ABI,
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  MarketEnsRecords,
  MarketStatus,
} from "@ko-rema/shared";

const ENS_RPC_URL =
  process.env.NEXT_PUBLIC_ENS_RPC_URL || "https://rpc.sepolia.org";
const ENS_UNIVERSAL_RESOLVER =
  process.env.NEXT_PUBLIC_ENS_UNIVERSAL_RESOLVER || ENSV2_SEPOLIA_CONTRACTS.universalResolver;
const ENS_RESOLVER_ADDRESS =
  process.env.NEXT_PUBLIC_ENS_RESOLVER_ADDRESS || "";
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

async function resolveTextKeysDirectly(
  ensName: string,
  keys: readonly string[]
): Promise<string[]> {
  const provider = getEnsProvider();
  const node = ethers.namehash(ensName);
  const dnsName = dnsEncodeHex(ensName);
  const textIface = new ethers.Interface(ENSIP10_TEXT_ABI);

  if (ENS_RESOLVER_ADDRESS && ENS_RESOLVER_ADDRESS !== ethers.ZeroAddress) {
    const resolver = new ethers.Contract(
      ENS_RESOLVER_ADDRESS,
      ENSV2_PERMISSIONED_RESOLVER_ABI,
      provider
    );
    const calls = keys.map((key) =>
      resolver.interface.encodeFunctionData("resolve", [
        dnsName,
        textIface.encodeFunctionData("text", [node, key]),
      ])
    );
    const rawResults: string[] = await resolver.multicall.staticCall(calls);
    return rawResults.map((raw) => {
      if (!raw || raw === "0x") return "";
      const [innerBytes] = resolver.interface.decodeFunctionResult("resolve", raw);
      if (!innerBytes || innerBytes === "0x") return "";
      const [decoded] = textIface.decodeFunctionResult("text", innerBytes);
      return String(decoded);
    });
  }

  const universal = new ethers.Contract(
    ENS_UNIVERSAL_RESOLVER,
    ENSV2_UNIVERSAL_RESOLVER_ABI,
    provider
  );
  const out: string[] = [];
  for (const key of keys) {
    const calldata = textIface.encodeFunctionData("text", [node, key]);
    const [rawResult] = await universal.resolve(dnsName, calldata);
    if (!rawResult || rawResult === "0x") {
      out.push("");
    } else {
      const [decoded] = textIface.decodeFunctionResult("text", rawResult);
      out.push(String(decoded));
    }
  }
  return out;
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
