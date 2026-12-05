import { ethers } from "ethers";
import { packetToBytes } from "viem/ens";
import {
  AgentEnsIdentity,
  ENS_AGENT_RECORD_KEYS,
  ENS_MARKET_RECORD_KEYS,
  ENSIP10_TEXT_ABI,
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  MarketEnsRecords,
  MarketStatus,
} from "@ko-rema/shared";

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
 *   UniversalResolver routes each name to (ENS_PERMISSIONED_RESOLVER_ADDRESS is an optional override).
 * - Writes live market risk records (*.ko-rema.eth) and agent identity/track record
 *   (agent.ko-rema.eth) using ONLY a scoped EAC text-setter signer key.
 * - Never fabricates fake records or swallows failed on-chain writes.
 */
export class EnsV2Adapter {
  private readonly provider: ethers.JsonRpcProvider | null;
  private readonly wallet: ethers.Wallet | null;
  private readonly universalResolverAddress: string;
  /** Optional override (ENS_PERMISSIONED_RESOLVER_ADDRESS). When empty, discovered per name via UR.findResolver. */
  private readonly permissionedResolverAddress: string;
  private readonly discoveredResolvers = new Map<string, string>();
  private readonly lastWritten = new Map<string, Record<string, string>>();
  /** Read-only providers tried in order: the configured RPC, then public Sepolia RPCs. */
  private readonly readProviders: ethers.JsonRpcProvider[] = [];
  private readonly readCache = new Map<string, { at: number; values: string[] }>();

  constructor(params: {
    rpcUrl: string;
    chainId: number;
    universalResolverAddress: string;
    permissionedResolverAddress: string;
    agentPrivateKey: string;
  }) {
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

  /**
   * The resolver that ENSv2 itself routes `ensName` to. ENS_PERMISSIONED_RESOLVER_ADDRESS
   * stays an optional override; otherwise the UniversalResolver walks the registry tree.
   */
  async findResolver(ensName: string): Promise<string> {
    if (
      this.permissionedResolverAddress &&
      this.permissionedResolverAddress !== ethers.ZeroAddress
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
    entries: Array<[string, string]>
  ): Promise<{ updatedKeys: string[]; txHash: string } | null> {
    const prev = this.lastWritten.get(ensName) ?? {};
    const changed = entries.filter(([k, v]) => prev[k] !== v);
    if (changed.length === 0) return null;

    const { resolver } = await this.requireWriter(ensName);
    const dnsName = encodeDnsName(ensName);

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
    const written = await this.writeKeys(next.ensName, entries);
    if (!written) return null;
    return {
      ensName: next.ensName,
      updatedKeys: written.updatedKeys,
      txHash: written.txHash,
      records: { ...next, updatedAt: new Date().toISOString() },
    };
  }

  async publishAgentIdentity(
    next: AgentEnsIdentity
  ): Promise<EnsUpdateResult<AgentEnsIdentity> | null> {
    const entries: Array<[string, string]> = ENS_AGENT_RECORD_KEYS.map((k) => [
      k,
      String(next[k]),
    ]);
    const written = await this.writeKeys(next.ensName, entries);
    if (!written) return null;
    return {
      ensName: next.ensName,
      updatedKeys: written.updatedKeys,
      txHash: written.txHash,
      records: { ...next, updatedAt: new Date().toISOString() },
    };
  }

  /** Reads text records by name through the ENSv2 UniversalResolver (no resolver address needed). */
  private async resolveTextKeys(ensName: string, keys: readonly string[]): Promise<string[]> {
    const cacheKey = `${ensName}|${keys.join(",")}`;
    const hit = this.readCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 20_000) return hit.values;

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
    const values = await this.resolveTextKeys(ensName, ENS_MARKET_RECORD_KEYS);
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

  async readAgentIdentity(ensName: string): Promise<AgentEnsIdentity> {
    const values = await this.resolveTextKeys(ensName, ENS_AGENT_RECORD_KEYS);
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
}
