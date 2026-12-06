import { ethers } from "ethers";
import { packetToBytes } from "viem/ens";
import {
  AgentEnsIdentity,
  ENS_AGENT_RECORD_KEYS,
  ENS_MARKET_RECORD_KEYS,
  ENS_UPDATED_AT_KEY,
  ENSIP10_TEXT_ABI,
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  MarketEnsRecords,
  MarketStatus,
} from "@ko-rema/shared";
import {
  BORROWER_RECORD_KEYS,
  borrowerLabel,
  ClosedOutcome,
  computeCreditTier,
  CreditTier,
  DEFAULT_POLICY,
  hasAnyPolicyRecord,
  KoRemaPolicy,
  parsePolicyRecords,
  parseRecentOutcomes,
  POLICY_ALL_KEYS,
  POLICY_ENS_NAME_LABEL,
} from "./policy.js";

/** ENSv2 PermissionedRegistry / UserRegistry surface used for the borrowers subtree. */
export const ENSV2_REGISTRY_ABI = [
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function getParent() view returns (address parent, string label)",
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource) state)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function setParent(address parent, string label)",
  "function setResolver(uint256 anyId, address resolver)",
  "function setSubregistry(uint256 anyId, address registry)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
  "function grantRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function revokeRootRoles(uint256 roleBitmap, address account) returns (bool)",
  "function hasRootRoles(uint256 roleBitmap, address account) view returns (bool)",
  "function roles(uint256 resource, address account) view returns (uint256)",
] as const;

/** RegistryRolesLib (ensdomains/contracts-v2): nybble 0, authorizes registering new names. Root only. */
export const REGISTRY_ROLE_REGISTRAR = 1n << 0n;

/**
 * Text record on borrowers.<root> (admin only resolver) that names the credit resolver: the
 * PermissionedResolver every borrower credit name points at. The agent key cannot change it.
 */
export const CREDIT_RESOLVER_TEXT_KEY = "ko-rema.creditResolver";

export type BorrowerOutcome = "repaid" | "liquidated" | "opened";

export interface BorrowerCredit {
  /** <label>.borrowers.ko-rema.eth */
  name: string;
  /** True when the name is registered AND owned by this address. */
  exists: boolean;
  owner: string | null;
  loansRepaid: number;
  loansLiquidated: number;
  lastLoan: string;
  tier: CreditTier;
  updatedAt: string;
}

export interface BorrowerOutcomeResult {
  name: string;
  registered: boolean;
  registerTxHash: string | null;
  recordTxHash: string | null;
  credit: BorrowerCredit;
}

export interface EnsUpdateResult<T> {
  ensName: string;
  updatedKeys: string[];
  txHash: string;
  records: T;
}

/**
 * Encodes an ENS name (e.g. "hbarx.ko-rema.eth") into DNS wire-format hex bytes
 * required by ENSv2 PermissionedResolver.setText(bytes name, string key, string value)
 * and UniversalResolverV2.resolve(bytes name, bytes data).
 */
export function encodeDnsName(ensName: string): `0x${string}` {
  const bytes = packetToBytes(ensName);
  return `0x${Buffer.from(bytes).toString("hex")}`;
}

/**
 * Load-bearing ENSv2 + Enhanced Access Control (EAC) Adapter.
 * - Reads by name through the ENSv2 UniversalResolver; writes go to the resolver the
 *   UniversalResolver routes each name to.
 * - Market and agent names (hbarx/hbar/sauce/agent.ko-rema.eth) live on the main resolver, where the
 *   agent key holds ROLE_SET_TEXT only on the exact keys it publishes (setter scoped EAC grants).
 *   ENS_PERMISSIONED_RESOLVER_ADDRESS is an optional override for these names only.
 * - Borrower credit names live on a separate credit resolver (found by name, or
 *   ENS_CREDIT_RESOLVER_ADDRESS), where the agent may only write the ko-rema.* credit keys.
 * - Never fabricates fake records or swallows failed on-chain writes.
 */
export class EnsV2Adapter {
  private readonly provider: ethers.JsonRpcProvider | null;
  private readonly wallet: ethers.Wallet | null;
  private readonly universalResolverAddress: string;
  /** Optional override (ENS_PERMISSIONED_RESOLVER_ADDRESS). When empty, discovered per name via UR.findResolver. */
  private readonly permissionedResolverAddress: string;
  /** Optional override (ENS_CREDIT_RESOLVER_ADDRESS). When empty, read from borrowers.<root>. */
  private creditResolverAddress: string;
  private readonly discoveredResolvers = new Map<string, string>();
  private readonly lastWritten = new Map<string, Record<string, string>>();
  /** Read-only providers tried in order: the configured RPC, then public Sepolia RPCs. */
  private readonly readProviders: ethers.JsonRpcProvider[] = [];
  private readonly readCache = new Map<string, { at: number; values: string[] }>();
  private readonly rootDomain: string;
  private borrowersRegistryAddress: string;
  /** Serializes every write from the agent key so nonces never collide. */
  private writeQueue: Promise<unknown> = Promise.resolve();
  /** Serializes read, modify, write of borrower credit records. */
  private borrowerLock: Promise<unknown> = Promise.resolve();
  private policyCache: { at: number; policy: KoRemaPolicy } | null = null;
  private lastGoodPolicy: KoRemaPolicy | null = null;

  constructor(params: {
    rpcUrl: string;
    chainId: number;
    universalResolverAddress: string;
    permissionedResolverAddress: string;
    agentPrivateKey: string;
    /** Defaults to ko-rema.eth. */
    rootDomain?: string;
    /** Optional; discovered from the ENSv2 registry tree when empty. */
    borrowersRegistryAddress?: string;
    /** Optional; read from the ko-rema.creditResolver record on borrowers.<root> when empty. */
    creditResolverAddress?: string;
  }) {
    this.creditResolverAddress = params.creditResolverAddress || "";
    this.rootDomain = params.rootDomain || "ko-rema.eth";
    this.borrowersRegistryAddress = params.borrowersRegistryAddress || "";
    this.universalResolverAddress = params.universalResolverAddress;
    this.permissionedResolverAddress = params.permissionedResolverAddress;

    if (params.rpcUrl) {
      const net = ethers.Network.from(params.chainId);
      const req = new ethers.FetchRequest(params.rpcUrl);
      req.timeout = 60_000;
      this.provider = new ethers.JsonRpcProvider(req, net, {
        staticNetwork: net,
        pollingInterval: 8000,
        batchMaxCount: 4,
      });
      if (
        params.agentPrivateKey &&
        params.agentPrivateKey.startsWith("0x") &&
        params.agentPrivateKey.length === 66
      ) {
        this.wallet = new ethers.Wallet(params.agentPrivateKey, this.provider);
      } else {
        this.wallet = null;
      }
    } else {
      this.provider = null;
      this.wallet = null;
    }

    const readUrls = [params.rpcUrl];
    if (params.chainId === 11155111) {
      readUrls.push("https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org");
    }
    for (const url of Array.from(new Set(readUrls.filter(Boolean)))) {
      const net = ethers.Network.from(params.chainId);
      const req = new ethers.FetchRequest(url);
      req.timeout = 15_000;
      this.readProviders.push(new ethers.JsonRpcProvider(req, net, { staticNetwork: net }));
    }
  }

  isWritable(): boolean {
    return this.wallet !== null;
  }

  private universal(): ethers.Contract {
    if (!this.provider) {
      throw new Error("ENSv2 RPC provider not configured (set ENS_RPC_URL in .env).");
    }
    return new ethers.Contract(
      this.universalResolverAddress,
      ENSV2_UNIVERSAL_RESOLVER_ABI,
      this.provider
    );
  }

  /** True for borrowers.<root> and every <label>.borrowers.<root> credit name. */
  private isBorrowerName(ensName: string): boolean {
    const b = this.borrowersEnsName();
    return ensName === b || ensName.endsWith(`.${b}`);
  }

  /**
   * The resolver that ENSv2 itself routes `ensName` to. ENS_PERMISSIONED_RESOLVER_ADDRESS
   * stays an optional override for the market and agent names only; borrower names always
   * follow the UniversalResolver, which walks the registry tree.
   */
  async findResolver(ensName: string): Promise<string> {
    if (
      this.permissionedResolverAddress &&
      this.permissionedResolverAddress !== ethers.ZeroAddress &&
      !this.isBorrowerName(ensName)
    ) {
      return this.permissionedResolverAddress;
    }
    const cached = this.discoveredResolvers.get(ensName);
    if (cached) return cached;
    const [resolver] = await this.universal().findResolver(encodeDnsName(ensName));
    if (!resolver || resolver === ethers.ZeroAddress) {
      throw new Error(
        `${ensName} has no resolver in the ENSv2 registry. Run register:ensv2 first.`
      );
    }
    this.discoveredResolvers.set(ensName, resolver);
    return resolver;
  }

  private async requireWriter(
    ensName: string
  ): Promise<{ wallet: ethers.Wallet; resolver: ethers.Contract }> {
    if (!this.wallet) {
      throw new Error(
        "ENSv2 writer is not configured. Set ENS_AGENT_PRIVATE_KEY (scoped EAC key) in .env."
      );
    }
    const resolverAddress = await this.findResolver(ensName);
    const resolver = new ethers.Contract(
      resolverAddress,
      ENSV2_PERMISSIONED_RESOLVER_ABI,
      this.wallet
    );
    return { wallet: this.wallet, resolver };
  }

  private async writeKeys(
    ensName: string,
    entries: Array<[string, string]>,
    opts: { stampAt?: string } = {}
  ): Promise<{ updatedKeys: string[]; txHash: string } | null> {
    const prev = this.lastWritten.get(ensName) ?? {};
    const changed = entries.filter(([k, v]) => prev[k] !== v);
    if (changed.length === 0) return null;
    // Stamp the real write time in the same multicall, only when something else changed.
    if (opts.stampAt) changed.push([ENS_UPDATED_AT_KEY, opts.stampAt]);

    const { resolver } = await this.requireWriter(ensName);
    const dnsName = encodeDnsName(ensName);

    const txHash = await this.enqueueWrite(async () => {
    let txHash: string;
    if (changed.length > 1) {
      const calls = changed.map(([key, value]) =>
        resolver.interface.encodeFunctionData("setText", [dnsName, key, value])
      );
      const tx = await resolver.multicall(calls);
      const rc = await tx.wait();
      txHash = rc?.hash ?? tx.hash;
    } else {
      const [key, value] = changed[0];
      const tx = await resolver.setText(dnsName, key, value);
      const rc = await tx.wait();
      txHash = rc?.hash ?? tx.hash;
    }
    return txHash;
    });

    const updatedMap = { ...prev };
    for (const [k, v] of changed) updatedMap[k] = v;
    this.lastWritten.set(ensName, updatedMap);

    return { updatedKeys: changed.map(([k]) => k), txHash };
  }

  async publishMarketRecords(next: MarketEnsRecords): Promise<EnsUpdateResult<MarketEnsRecords> | null> {
    const entries: Array<[string, string]> = ENS_MARKET_RECORD_KEYS.map((k) => [
      k,
      String(next[k]),
    ]);
    const stampAt = new Date().toISOString();
    const written = await this.writeKeys(next.ensName, entries, { stampAt });
    if (!written) return null;
    return {
      ensName: next.ensName,
      updatedKeys: written.updatedKeys,
      txHash: written.txHash,
      records: { ...next, updatedAt: stampAt },
    };
  }

  async publishAgentIdentity(
    next: AgentEnsIdentity
  ): Promise<EnsUpdateResult<AgentEnsIdentity> | null> {
    const entries: Array<[string, string]> = ENS_AGENT_RECORD_KEYS.map((k) => [
      k,
      String(next[k]),
    ]);
    const stampAt = new Date().toISOString();
    const written = await this.writeKeys(next.ensName, entries, { stampAt });
    if (!written) return null;
    return {
      ensName: next.ensName,
      updatedKeys: written.updatedKeys,
      txHash: written.txHash,
      records: { ...next, updatedAt: stampAt },
    };
  }

  /** Reads text records by name through the ENSv2 UniversalResolver (no resolver address needed). */
  private async resolveTextKeys(
    ensName: string,
    keys: readonly string[],
    opts: { fresh?: boolean } = {}
  ): Promise<string[]> {
    const cacheKey = `${ensName}|${keys.join(",")}`;
    const hit = this.readCache.get(cacheKey);
    if (!opts.fresh && hit && Date.now() - hit.at < 20_000) return hit.values;

    const node = ethers.namehash(ensName);
    const dnsName = encodeDnsName(ensName);
    const textIface = new ethers.Interface(ENSIP10_TEXT_ABI);
    let lastErr: unknown = new Error("No ENS RPC configured");

    for (const provider of this.readProviders) {
      try {
        const universal = new ethers.Contract(
          this.universalResolverAddress,
          ENSV2_UNIVERSAL_RESOLVER_ABI,
          provider
        );
        const values = await Promise.all(
          keys.map(async (key) => {
            const calldata = textIface.encodeFunctionData("text", [node, key]);
            const [rawResult] = await universal.resolve(dnsName, calldata);
            if (!rawResult || rawResult === "0x") return "";
            const [decoded] = textIface.decodeFunctionResult("text", rawResult);
            return String(decoded);
          })
        );
        this.readCache.set(cacheKey, { at: Date.now(), values });
        return values;
      } catch (err) {
        lastErr = err;
      }
    }
    if (hit) return hit.values;
    throw lastErr;
  }

  async readMarketRecords(ensName: string): Promise<MarketEnsRecords> {
    const values = await this.resolveTextKeys(ensName, [...ENS_MARKET_RECORD_KEYS, ENS_UPDATED_AT_KEY]);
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
      // The stored write time; empty until the agent has stamped this name.
      updatedAt: updatedAt || "",
    };
  }

  async readAgentIdentity(ensName: string): Promise<AgentEnsIdentity> {
    const values = await this.resolveTextKeys(ensName, [...ENS_AGENT_RECORD_KEYS, ENS_UPDATED_AT_KEY]);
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

  // -------------------------------------------------------------------------------------------
  // Write queue
  // -------------------------------------------------------------------------------------------

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(fn, fn);
    this.writeQueue = run.catch(() => undefined);
    return run;
  }

  private withBorrowerLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.borrowerLock.then(fn, fn);
    this.borrowerLock = run.catch(() => undefined);
    return run;
  }

  /** Runs a read against each read provider in turn until one answers. */
  private async withReadProvider<T>(fn: (provider: ethers.JsonRpcProvider) => Promise<T>): Promise<T> {
    let lastErr: unknown = new Error("No ENS RPC configured");
    for (const provider of this.readProviders) {
      try {
        return await fn(provider);
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr;
  }

  // -------------------------------------------------------------------------------------------
  // Rulebook: policy.ko-rema.eth
  // -------------------------------------------------------------------------------------------

  policyEnsName(): string {
    return `${POLICY_ENS_NAME_LABEL}.${this.rootDomain}`;
  }

  /**
   * Reads the agent's rulebook from policy.ko-rema.eth through the UniversalResolver.
   * Cached for 30s. If ENS cannot be read (or holds no rulebook), returns the last good policy
   * flagged source "cached", or the built in defaults flagged source "defaults". Never throws.
   */
  async readPolicy(): Promise<KoRemaPolicy> {
    if (this.policyCache && Date.now() - this.policyCache.at < 30_000) {
      return this.policyCache.policy;
    }
    try {
      const values = await this.resolveTextKeys(this.policyEnsName(), POLICY_ALL_KEYS, {
        fresh: true,
      });
      if (!hasAnyPolicyRecord(values)) throw new Error("policy name holds no records");
      const policy = parsePolicyRecords(values, DEFAULT_POLICY, "ens");
      this.lastGoodPolicy = policy;
      this.policyCache = { at: Date.now(), policy };
      return policy;
    } catch {
      const fallback: KoRemaPolicy = this.lastGoodPolicy
        ? { ...this.lastGoodPolicy, source: "cached" }
        : { ...DEFAULT_POLICY, source: "defaults" };
      // Retry ENS sooner than the full TTL after a failure.
      this.policyCache = { at: Date.now() - 20_000, policy: fallback };
      return fallback;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Borrower credit names: <label>.borrowers.ko-rema.eth
  // -------------------------------------------------------------------------------------------

  borrowersEnsName(): string {
    return `borrowers.${this.rootDomain}`;
  }

  borrowerEnsName(address: string): string {
    return `${borrowerLabel(address)}.${this.borrowersEnsName()}`;
  }

  /**
   * The UserRegistry that holds every <label>.borrowers.<root> name. Discovered by walking the
   * ENSv2 registry tree from the UniversalResolver's root registry (root, eth, ko-rema, borrowers).
   */
  async getBorrowersRegistry(): Promise<string> {
    if (this.borrowersRegistryAddress) return this.borrowersRegistryAddress;
    const addr = await this.withReadProvider(async (provider) => {
      const ur = new ethers.Contract(
        this.universalResolverAddress,
        ["function ROOT_REGISTRY() view returns (address)"],
        provider
      );
      let registry: string = await ur.ROOT_REGISTRY();
      const labels = this.borrowersEnsName().split(".").reverse(); // eth, ko-rema, borrowers
      for (const label of labels) {
        const r = new ethers.Contract(registry, ENSV2_REGISTRY_ABI, provider);
        registry = await r.getSubregistry(label);
        if (!registry || registry === ethers.ZeroAddress) {
          throw new Error(`${this.borrowersEnsName()} has no subregistry. Run setup:borrowers first.`);
        }
      }
      return registry;
    });
    this.borrowersRegistryAddress = addr;
    return addr;
  }

  /**
   * The PermissionedResolver that serves borrower credit names. ENS_CREDIT_RESOLVER_ADDRESS is an
   * optional override; otherwise it is read by name: the ko-rema.creditResolver text record on
   * borrowers.<root>, which sits on an admin only resolver the agent key cannot write.
   */
  async getCreditResolver(): Promise<string> {
    if (this.creditResolverAddress && this.creditResolverAddress !== ethers.ZeroAddress) {
      return this.creditResolverAddress;
    }
    const [addr] = await this.resolveTextKeys(this.borrowersEnsName(), [CREDIT_RESOLVER_TEXT_KEY], {
      fresh: true,
    });
    if (!addr || !ethers.isAddress(addr) || addr === ethers.ZeroAddress) {
      throw new Error(
        `${this.borrowersEnsName()} has no ${CREDIT_RESOLVER_TEXT_KEY} record. Run scope:agent-roles first.`
      );
    }
    this.creditResolverAddress = ethers.getAddress(addr);
    return this.creditResolverAddress;
  }

  /** Registry state of a borrower's label: owner is null when the name is not registered. */
  private async borrowerNameOwner(address: string): Promise<string | null> {
    const registryAddr = await this.getBorrowersRegistry();
    const label = borrowerLabel(address);
    return this.withReadProvider(async (provider) => {
      const reg = new ethers.Contract(registryAddr, ENSV2_REGISTRY_ABI, provider);
      const state = await reg.getState(BigInt(ethers.id(label)));
      // Status: 0 available, 1 reserved, 2 registered. Expired names read back as available.
      if (Number(state.status) !== 2) return null;
      const owner: string = await reg.ownerOf(BigInt(state.tokenId));
      return owner && owner !== ethers.ZeroAddress ? ethers.getAddress(owner) : null;
    });
  }

  /**
   * Makes sure `address` owns <label>.borrowers.ko-rema.eth and returns that name. Registers it
   * with the agent key (registrar role on the borrowers registry only) when missing, pointing at
   * the credit resolver. The name is minted to the borrower, with no token roles, so it cannot be
   * transferred or repointed.
   * Throws if the label is already held by a different address (10 hex char prefix collision).
   */
  async ensureBorrowerName(address: string): Promise<string> {
    const borrower = ethers.getAddress(address);
    const name = this.borrowerEnsName(borrower);
    const owner = await this.borrowerNameOwner(borrower);
    if (owner) {
      if (owner !== borrower) {
        throw new Error(`${name} is held by another address; credit cannot be shared.`);
      }
      return name;
    }
    await this.registerBorrowerName(borrower);
    return name;
  }

  private async registerBorrowerName(borrower: string): Promise<string> {
    if (!this.wallet || !this.provider) {
      throw new Error("ENSv2 writer is not configured. Set ENS_AGENT_PRIVATE_KEY in .env.");
    }
    const wallet = this.wallet;
    const provider = this.provider;
    const registryAddr = await this.getBorrowersRegistry();
    const label = borrowerLabel(borrower);
    // New credit names point at the credit resolver, never at the main resolver.
    const resolver = await this.getCreditResolver();
    return this.enqueueWrite(async () => {
      const reg = new ethers.Contract(registryAddr, ENSV2_REGISTRY_ABI, wallet);
      // Re-check inside the queue: another call may have registered it already.
      const state = await reg.getState(BigInt(ethers.id(label)));
      if (Number(state.status) === 2) return "already-registered";
      // Child names live as long as borrowers.<root> does.
      const [parentAddr, parentLabel] = await reg.getParent();
      const parent = new ethers.Contract(parentAddr, ENSV2_REGISTRY_ABI, provider);
      const parentState = await parent.getState(BigInt(ethers.id(parentLabel)));
      const expiry = BigInt(parentState.expiry);
      await reg.register.staticCall(label, borrower, ethers.ZeroAddress, resolver, 0n, expiry);
      const tx = await reg.register(label, borrower, ethers.ZeroAddress, resolver, 0n, expiry);
      const rc = await tx.wait();
      if (!rc || rc.status !== 1) throw new Error(`Borrower name registration reverted: ${tx.hash}`);
      return rc.hash;
    });
  }

  private async readBorrowerRecords(
    name: string,
    fresh: boolean
  ): Promise<{ repaid: number; liquidated: number; lastLoan: string; updatedAt: string; recent: ClosedOutcome[] }> {
    const keys = [
      BORROWER_RECORD_KEYS.loansRepaid,
      BORROWER_RECORD_KEYS.loansLiquidated,
      BORROWER_RECORD_KEYS.lastLoan,
      BORROWER_RECORD_KEYS.updatedAt,
      BORROWER_RECORD_KEYS.recent,
    ];
    let values = await this.resolveTextKeys(name, keys, { fresh });
    // Prefer what this process itself wrote last (RPC nodes can lag right after a write).
    const local = this.lastWritten.get(name);
    if (local) values = keys.map((k, i) => (local[k] !== undefined ? local[k] : values[i]));
    const toInt = (v: string) => {
      const n = parseInt(v || "0", 10);
      return Number.isFinite(n) && n >= 0 ? n : 0;
    };
    return {
      repaid: toInt(values[0]),
      liquidated: toInt(values[1]),
      lastLoan: values[2] || "",
      updatedAt: values[3] || "",
      recent: parseRecentOutcomes(values[4]),
    };
  }

  /** Credit for a borrower address, read by name. exists is false when it has no credit name yet. */
  async readBorrowerCredit(address: string): Promise<BorrowerCredit> {
    const borrower = ethers.getAddress(address);
    const name = this.borrowerEnsName(borrower);
    const owner = await this.borrowerNameOwner(borrower);
    if (!owner || owner !== borrower) {
      return {
        name,
        exists: false,
        owner,
        loansRepaid: 0,
        loansLiquidated: 0,
        lastLoan: "",
        tier: "new",
        updatedAt: "",
      };
    }
    const r = await this.readBorrowerRecords(name, false);
    return {
      name,
      exists: true,
      owner,
      loansRepaid: r.repaid,
      loansLiquidated: r.liquidated,
      lastLoan: r.lastLoan,
      tier: computeCreditTier(r.repaid, r.liquidated, r.recent),
      updatedAt: r.updatedAt,
    };
  }

  /**
   * Records a loan event on the borrower's credit name (registering the name first if needed).
   * "opened" only moves lastLoan; "repaid" and "liquidated" update the counters and the tier.
   */
  async recordBorrowerOutcome(
    address: string,
    outcome: BorrowerOutcome,
    loanId: string | number | bigint
  ): Promise<BorrowerOutcomeResult> {
    const borrower = ethers.getAddress(address);
    return this.withBorrowerLock(async () => {
      const name = this.borrowerEnsName(borrower);
      const ownerBefore = await this.borrowerNameOwner(borrower);
      let registerTxHash: string | null = null;
      if (!ownerBefore) {
        registerTxHash = await this.registerBorrowerName(borrower);
        if (registerTxHash === "already-registered") registerTxHash = null;
      } else if (ownerBefore !== borrower) {
        throw new Error(`${name} is held by another address; credit cannot be shared.`);
      }

      const cur = await this.readBorrowerRecords(name, true);
      let { repaid, liquidated, recent } = cur;
      if (outcome === "repaid") {
        repaid += 1;
        recent = [...recent, "R" as ClosedOutcome].slice(-3);
      } else if (outcome === "liquidated") {
        liquidated += 1;
        recent = [...recent, "L" as ClosedOutcome].slice(-3);
      }
      const tier = computeCreditTier(repaid, liquidated, recent);
      const updatedAt = new Date().toISOString();
      const lastLoan = `${String(loanId)}:${outcome}`;
      const written = await this.writeKeys(name, [
        [BORROWER_RECORD_KEYS.loansRepaid, String(repaid)],
        [BORROWER_RECORD_KEYS.loansLiquidated, String(liquidated)],
        [BORROWER_RECORD_KEYS.lastLoan, lastLoan],
        [BORROWER_RECORD_KEYS.creditTier, tier],
        [BORROWER_RECORD_KEYS.recent, recent.join(",")],
        [BORROWER_RECORD_KEYS.updatedAt, updatedAt],
      ]);
      return {
        name,
        registered: registerTxHash !== null,
        registerTxHash,
        recordTxHash: written?.txHash ?? null,
        credit: {
          name,
          exists: true,
          owner: borrower,
          loansRepaid: repaid,
          loansLiquidated: liquidated,
          lastLoan,
          tier,
          updatedAt,
        },
      };
    });
  }
}
