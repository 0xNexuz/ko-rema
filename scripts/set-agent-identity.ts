import { ethers } from "ethers";
import { ENSV2_PERMISSIONED_RESOLVER_ABI } from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { encodeDnsName, EnsV2Adapter } from "../agent/src/adapters/ensv2.js";

/**
 * Gives agent.ko-rema.eth a full agent identity (admin key, run once, idempotent):
 * - addr records: the agent's EVM address (coin type 60) and the same address for Hedera
 *   testnet under ENSIP-11 (coin type 0x80000000 | 296), so the name resolves to the account
 *   that signs every LoanBook action.
 * - ENSIP-26 agent records: agent-context (what the agent does and how to call it) and
 *   agent-endpoint[web] / agent-endpoint[api].
 *
 * Usage: npm --workspace=agent run set:agent-identity
 */
const APP_URL = "https://korema.vercel.app";
const API_URL = "https://ko-rema-agent.onrender.com";

const AGENT_CONTEXT = `# Ko-Rema lending agent

Lends USDC on Hedera against HBARX, HBAR and SAUCE. Values collateral at min(oracle, real SaucerSwap sell quote for the exact size) and refuses and pauses a market when the two split by more than 15%.

- Hedera account: {HEDERA_ACCOUNT}
- Contract: LoanBook {LOANBOOK} (Hedera testnet)
- Decision log: Hedera Consensus Service topic {HCS_TOPIC}
- Markets: hbarx.ko-rema.eth, hbar.ko-rema.eth, sauce.ko-rema.eth (each holds loanbook, haircut, maxLTV, capacity, status)

## Ask for a quote
POST ${API_URL}/api/quote
{"marketKey":"hbarx","collateralAmount":2000,"requestedUsdc":100}

Returns APPROVE, DOWNSIZE_APPROVE or REJECT with the oracle value, the real exit quote and the reason.

## Pay per answer (x402, Hedera testnet, HBAR)
GET ${API_URL}/x402 lists prices. POST ${API_URL}/x402/assess (0.05 HBAR) and ${API_URL}/x402/quote (0.1 HBAR) answer 402 until paid with the Hedera exact scheme.`;

async function main() {
  const config = loadConfig();
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  if (!adminKey) throw new Error("Set ENS_ADMIN_PRIVATE_KEY in .env");

  const net = ethers.Network.from(config.ensNetwork === "mainnet" ? 1 : 11155111);
  const provider = new ethers.JsonRpcProvider(config.ensRpcUrl, net, { staticNetwork: net });
  const admin = new ethers.Wallet(adminKey, provider);
  const agentEvm = new ethers.Wallet(config.hederaPrivateKey).address;

  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: Number(net.chainId),
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: "",
    agentPrivateKey: "",
  });
  const name = config.agentEnsName;
  const resolverAddr = await ens.findResolver(name);
  const resolver = new ethers.Contract(resolverAddr, ENSV2_PERMISSIONED_RESOLVER_ABI, admin);
  const dns = encodeDnsName(name);

  const hederaTestnetCoinType = 0x80000000n | 296n;
  const texts: Array<[string, string]> = [
    [
      "agent-context",
      AGENT_CONTEXT.replace("{HEDERA_ACCOUNT}", config.hederaAccountId)
        .replace("{LOANBOOK}", config.loanBookAddress)
        .replace("{HCS_TOPIC}", config.agentHcsTopicId),
    ],
    ["agent-endpoint[web]", APP_URL],
    ["agent-endpoint[api]", API_URL],
    ["agent-endpoint[x402]", `${API_URL}/x402`],
    ["ko-rema.proof", `https://hashscan.io/testnet/topic/${config.agentHcsTopicId}`],
    ["ko-rema.proofNote", "The counters on this name are written by the agent. Every decision behind them is on this Hedera Consensus Service topic, written before the action, so anyone can recount them."],
    ["url", APP_URL],
    ["description", "AI lending agent on Hedera that lends against the real exit, not the oracle price."],
  ];

  const calls = [
    resolver.interface.encodeFunctionData("setAddress", [dns, 60n, agentEvm]),
    resolver.interface.encodeFunctionData("setAddress", [dns, hederaTestnetCoinType, agentEvm]),
    ...texts.map(([k, v]) => resolver.interface.encodeFunctionData("setText", [dns, k, v])),
  ];
  const tx = await resolver.multicall(calls);
  const rc = await tx.wait();
  console.log(`[ko-rema/ens] ${name}: addr(60) and addr(Hedera testnet) = ${agentEvm}`);
  console.log(`[ko-rema/ens] ENSIP-26 records set: ${texts.map(([k]) => k).join(", ")}`);
  console.log(`[ko-rema/ens] tx https://sepolia.etherscan.io/tx/${rc?.hash ?? tx.hash}`);
}

main().catch((err) => {
  console.error("[ko-rema/ens] Failed:", err);
  process.exit(1);
});
