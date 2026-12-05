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
 * - Reads directly through ENSv2 UniversalResolverV2 / PermissionedResolver.
 * - Writes live market risk records (*.ko-rema.eth) and agent identity/track record
 *   (agent.ko-rema.eth) using ONLY a scoped EAC text-setter signer key.
 * - Never fabricates fake records or swallows failed on-chain writes.
 */
export class EnsV2Adapter {
  private readonly provider: ethers.JsonRpcProvider | null;
  private readonly wallet: ethers.Wallet | null;
  private readonly universalResolverAddress: string;
  private readonly permissionedResolverAddress: string;
  private readonly lastWritten = new Map<string, Record<string, string>>();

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
  }

  isWritable(): boolean {
    return (
      this.wallet !== null &&
      Boolean(this.permissionedResolverAddress) &&
      this.permissionedResolverAddress !== ethers.ZeroAddress
    );
  }

  private requireWriter(): { wallet: ethers.Wallet; resolver: ethers.Contract } {
    if (!this.wallet) {
      throw new Error(
        "ENSv2 writer is not configured. Set ENS_AGENT_PRIVATE_KEY (scoped EAC key) in .env."
      );
    }
    if (
      !this.permissionedResolverAddress ||
      this.permissionedResolverAddress === ethers.ZeroAddress
    ) {
      throw new Error(
        "ENSv2 PermissionedResolver address is missing. Run setup:ensv2 and set ENS_PERMISSIONED_RESOLVER_ADDRESS in .env."
      );
    }
    const resolver = new ethers.Contract(
      this.permissionedResolverAddress,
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

    const { resolver } = this.requireWriter();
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

  private async resolveTextKeys(ensName: string, keys: readonly string[]): Promise<string[]> {
    if (!this.provider) {
      throw new Error("ENSv2 RPC provider not configured (set ENS_RPC_URL in .env).");
    }

    const node = ethers.namehash(ensName);
    const dnsName = encodeDnsName(ensName);
    const textIface = new ethers.Interface(ENSIP10_TEXT_ABI);

    // 1. Single-RPC-call multicall(resolve(...)) on deployed ENSv2 PermissionedResolver
    if (
      this.permissionedResolverAddress &&
      this.permissionedResolverAddress !== ethers.ZeroAddress
    ) {
      const resolver = new ethers.Contract(
        this.permissionedResolverAddress,
        ENSV2_PERMISSIONED_RESOLVER_ABI,
        this.provider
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

    // 2. Fallback via ENSv2 UniversalResolverV2
    const universal = new ethers.Contract(
      this.universalResolverAddress,
      ENSV2_UNIVERSAL_RESOLVER_ABI,
      this.provider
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
