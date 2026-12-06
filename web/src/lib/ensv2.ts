import { ethers } from "ethers";
import {
  AgentEnsIdentity,
  ENS_AGENT_RECORD_KEYS,
  ENS_MARKET_RECORD_KEYS,
  ENS_UPDATED_AT_KEY,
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

let ensProvider: ethers.AbstractProvider | null = null;

/** The configured RPC first, then public Sepolia RPCs: one slow or rate limited RPC no longer breaks the page. */
function getEnsProvider(): ethers.AbstractProvider {
  if (ensProvider) return ensProvider;
  const chainId = ENS_RPC_URL.includes("sepolia") || !ENS_RPC_URL.includes("mainnet") ? 11155111 : 1;
  const net = ethers.Network.from(chainId);
  const urls = Array.from(
    new Set(
      chainId === 11155111
        ? [ENS_RPC_URL, "https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org", "https://1rpc.io/sepolia"]
        : [ENS_RPC_URL]
    )
  );
  const providers = urls.map(
    (url, i) => ({
      provider: new ethers.JsonRpcProvider(url, net, { staticNetwork: net, batchMaxCount: 4 }),
      priority: i + 1,
      stallTimeout: 2_500,
      weight: 1,
    })
  );
  ensProvider = new ethers.FallbackProvider(providers, net, { quorum: 1 });
  return ensProvider;
}

const textCache = new Map<string, { at: number; values: string[] }>();

/**
 * Resolves text records strictly by name through the ENSv2 UniversalResolver.
 * The UniversalResolver walks root -> eth -> ko-rema.eth -> subregistry to find each
 * name's resolver, so no resolver address is configured or baked into the bundle.
 */
async function resolveTextKeysDirectly(
  ensName: string,
  keys: readonly string[]
): Promise<string[]> {
  const cacheKey = `${ensName}|${keys.join(",")}`;
  const hit = textCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 8_000) return hit.values;
  try {
    const values = await resolveTextKeysOnce(ensName, keys);
    textCache.set(cacheKey, { at: Date.now(), values });
    return values;
  } catch (err) {
    if (hit) return hit.values;
    // One retry: public RPCs drop the occasional request.
    const values = await resolveTextKeysOnce(ensName, keys).catch(() => {
      throw err;
    });
    textCache.set(cacheKey, { at: Date.now(), values });
    return values;
  }
}

async function resolveTextKeysOnce(ensName: string, keys: readonly string[]): Promise<string[]> {
  const provider = getEnsProvider();
  const node = ethers.namehash(ensName);
  const dnsName = dnsEncodeHex(ensName);
  const textIface = new ethers.Interface(ENSIP10_TEXT_ABI);
  const universal = new ethers.Contract(
    ENS_UNIVERSAL_RESOLVER,
    ENSV2_UNIVERSAL_RESOLVER_ABI,
    provider
  );

  const readOne = async (key: string): Promise<string | null> => {
    const calldata = textIface.encodeFunctionData("text", [node, key]);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const [rawResult] = await universal.resolve(dnsName, calldata);
        if (!rawResult || rawResult === "0x") return "";
        const [decoded] = textIface.decodeFunctionResult("text", rawResult);
        return String(decoded);
      } catch {
        await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
      }
    }
    return null;
  };

  // Public RPCs rate limit bursts: read at most 4 records at a time, retry each, and only fail
  // the whole name if nothing at all could be read.
  const out: Array<string | null> = new Array(keys.length).fill(null);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(4, keys.length) }, async () => {
      while (next < keys.length) {
        const i = next++;
        out[i] = await readOne(keys[i]);
      }
    })
  );
  if (out.every((v) => v === null)) throw new Error("ENS unreachable");
  return out.map((v) => v ?? "");
}

/**
 * Direct client-side ENSv2 resolution (load-bearing discovery & circuit-breaker source of truth).
 * Resolves market parameters directly from Sepolia/Mainnet ENSv2 contracts without trusting
 * any centralized backend API.
 */
export async function resolveMarketFromEnsV2(ensName: string): Promise<MarketEnsRecords> {
  const values = await resolveTextKeysDirectly(ensName, [...ENS_MARKET_RECORD_KEYS, ENS_UPDATED_AT_KEY]);
  const [loanbook, hcsTopic, haircut, maxLTV, capacity, statusRaw, updatedAt] = values;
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
    // The time the agent last wrote these records, stored on chain; empty until it has.
    updatedAt: updatedAt || "",
  };
}

export async function resolveAgentFromEnsV2(
  ensName = `agent.${ENS_ROOT_DOMAIN}`
): Promise<AgentEnsIdentity> {
  const values = await resolveTextKeysDirectly(ensName, [...ENS_AGENT_RECORD_KEYS, ENS_UPDATED_AT_KEY]);
  const [hederaAccount, hcsTopic, loansUnderwritten, attacksBlocked, badDebtUsdc, strategyModel, updatedAt] =
    values;

  return {
    ensName,
    hederaAccount,
    hcsTopic,
    loansUnderwritten,
    attacksBlocked,
    badDebtUsdc,
    strategyModel,
    updatedAt: updatedAt || "",
  };
}

/** Shows a stored ko-rema.updatedAt value, or "not yet" when the agent has not stamped the name. */
export function formatEnsUpdatedAt(v: string | undefined): string {
  if (!v) return "not yet";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString();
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

// ---------------------------------------------------------------------------------------------
// Agent page: rulebook, borrower credit names, ERC-8004 links (all read by name in the browser)
// ---------------------------------------------------------------------------------------------

/** Reads any text records on any name through the UniversalResolver. Missing records read as "". */
export async function resolveTextRecords(
  ensName: string,
  keys: readonly string[]
): Promise<Record<string, string>> {
  const values = await resolveTextKeysDirectly(ensName, keys);
  return Object.fromEntries(keys.map((k, i) => [k, values[i] ?? ""]));
}

/** addr(node) (coin type 60) through the UniversalResolver. */
export async function resolveEthAddress(ensName: string): Promise<string | null> {
  const iface = new ethers.Interface(["function addr(bytes32 node) view returns (address)"]);
  const universal = new ethers.Contract(
    ENS_UNIVERSAL_RESOLVER,
    ENSV2_UNIVERSAL_RESOLVER_ABI,
    getEnsProvider()
  );
  const [raw] = await universal.resolve(
    dnsEncodeHex(ensName),
    iface.encodeFunctionData("addr", [ethers.namehash(ensName)])
  );
  if (!raw || raw === "0x") return null;
  const [addr] = iface.decodeFunctionResult("addr", raw);
  return addr && addr !== ethers.ZeroAddress ? String(addr) : null;
}

/** Resolver the UniversalResolver routes a name to. */
export async function findEnsResolver(ensName: string): Promise<string | null> {
  const universal = new ethers.Contract(
    ENS_UNIVERSAL_RESOLVER,
    ENSV2_UNIVERSAL_RESOLVER_ABI,
    getEnsProvider()
  );
  const [resolver] = await universal.findResolver(dnsEncodeHex(ensName));
  return resolver && resolver !== ethers.ZeroAddress ? String(resolver) : null;
}

export const POLICY_ENS_NAME = `policy.${ENS_ROOT_DOMAIN}`;
export const BORROWERS_ENS_NAME = `borrowers.${ENS_ROOT_DOMAIN}`;

export const POLICY_ROWS: Array<{ key: string; label: string; format: (v: string) => string }> = [
  { key: "ko-rema.maxDivergenceBps", label: "Pause when oracle and real exit split by more than", format: (v) => bpsToPct(v) },
  { key: "ko-rema.maxSlippageBps", label: "Most slippage accepted when selling collateral", format: (v) => bpsToPct(v) },
  { key: "ko-rema.baseLtvBps", label: "Starting loan to value", format: (v) => bpsToPct(v) },
  { key: "ko-rema.minLtvBps", label: "Lowest loan to value before lending stops", format: (v) => bpsToPct(v) },
  { key: "ko-rema.minOpeningHealth", label: "Health a new loan must start with", format: (v) => v },
  { key: "ko-rema.maxHoldMinutes", label: "Longest wait before liquidating into a suspected manipulated dump", format: (v) => (v ? `${v} min` : "") },
  { key: "ko-rema.holdMinCexHealth", label: "Health needed at the exchange price to keep waiting", format: (v) => v },
  { key: "ko-rema.attackCostSafetyFactor", label: "Total lending in a market stays under this share of what it costs to fake its price", format: (v) => v ? `${Math.round(Number(v) * 100)}%` : v },
  { key: "ko-rema.perLoanCapUsdc", label: "Largest single loan", format: (v) => v ? `${Number(v).toLocaleString()} USDC` : v },
];

function bpsToPct(v: string): string {
  const n = Number(v);
  if (!v || !Number.isFinite(n)) return v;
  return `${(n / 100).toFixed(n % 100 === 0 ? 0 : 2)}%`;
}

export const BORROWER_KEYS = {
  loansRepaid: "ko-rema.loansRepaid",
  loansLiquidated: "ko-rema.loansLiquidated",
  lastLoan: "ko-rema.lastLoan",
  creditTier: "ko-rema.creditTier",
  updatedAt: "ko-rema.updatedAt",
} as const;

export function borrowerLabelFor(address: string): string {
  return address.trim().toLowerCase().replace(/^0x/, "").slice(0, 10);
}

const REGISTRY_READ_ABI = [
  "function getSubregistry(string label) view returns (address)",
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource) state)",
  "function ownerOf(uint256 tokenId) view returns (address)",
] as const;

let borrowersRegistryPromise: Promise<string> | null = null;

/** Walks the ENSv2 registry tree from the UniversalResolver root: eth, ko-rema, borrowers. */
function getBorrowersRegistry(): Promise<string> {
  if (!borrowersRegistryPromise) {
    borrowersRegistryPromise = (async () => {
      const provider = getEnsProvider();
      const ur = new ethers.Contract(
        ENS_UNIVERSAL_RESOLVER,
        ["function ROOT_REGISTRY() view returns (address)"],
        provider
      );
      let registry: string = await ur.ROOT_REGISTRY();
      for (const label of BORROWERS_ENS_NAME.split(".").reverse()) {
        registry = await new ethers.Contract(registry, REGISTRY_READ_ABI, provider).getSubregistry(label);
        if (!registry || registry === ethers.ZeroAddress) throw new Error("no borrowers registry");
      }
      return registry;
    })().catch((err) => {
      borrowersRegistryPromise = null;
      throw err;
    });
  }
  return borrowersRegistryPromise;
}

export interface BorrowerCreditView {
  name: string;
  exists: boolean;
  owner: string | null;
  ownedByAddress: boolean;
  records: Record<string, string>;
}

/** Credit name of a borrower address and its records, read in the browser. */
export async function resolveBorrowerCredit(address: string): Promise<BorrowerCreditView> {
  const checksum = ethers.getAddress(address);
  const name = `${borrowerLabelFor(checksum)}.${BORROWERS_ENS_NAME}`;
  const registry = new ethers.Contract(await getBorrowersRegistry(), REGISTRY_READ_ABI, getEnsProvider());
  const state = await registry.getState(BigInt(ethers.id(borrowerLabelFor(checksum))));
  if (Number(state.status) !== 2) {
    return { name, exists: false, owner: null, ownedByAddress: false, records: {} };
  }
  const owner = String(await registry.ownerOf(BigInt(state.tokenId)));
  const records = await resolveTextRecords(name, Object.values(BORROWER_KEYS));
  return {
    name,
    exists: true,
    owner,
    ownedByAddress: owner.toLowerCase() === checksum.toLowerCase(),
    records,
  };
}

/** Ko-Rema's ERC-8004 registrations (contracts/deployments.erc8004.json). */
export const ERC8004_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e";
export const ERC8004_REGISTRATIONS = [
  {
    chain: "Hedera testnet",
    chainId: 296,
    agentId: 439,
    ensip25Key: "agent-registration[0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e][439]",
    url: "https://hashscan.io/testnet/contract/0x8004A818BFB912233c491871b3d84c89A494BD9e",
  },
  {
    chain: "Ethereum Sepolia",
    chainId: 11155111,
    agentId: 11902,
    ensip25Key: "agent-registration[0x0001000003aa36a7148004a818bfb912233c491871b3d84c89a494bd9e][11902]",
    url: "https://sepolia.etherscan.io/nft/0x8004A818BFB912233c491871b3d84c89A494BD9e/11902",
  },
] as const;
