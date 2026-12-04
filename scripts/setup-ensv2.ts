import { ethers } from "ethers";
import { ENSV2_PERMISSIONED_RESOLVER_ABI, MarketKey } from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { encodeDnsName, EnsV2Adapter } from "../agent/src/adapters/ensv2.js";

/**
 * Configures live ENSv2 Enhanced Access Control (EAC) permissions and publishes
 * initial records for:
 *   - agent.ko-rema.eth  (agent identity, Hedera account, HCS topic, track record)
 *   - hbarx.ko-rema.eth  (loanbook, hcsTopic, haircut, maxLTV, capacity, status)
 *   - hbar.ko-rema.eth
 *   - sauce.ko-rema.eth
 *
 * EAC security boundary:
 *   - Admin wallet grants the autonomous agent ONLY ROLE_SET_TEXT on PermissionedResolver.
 *   - Agent CANNOT transfer subnames or modify admin/address records.
 *   - Admin can revoke the agent role in a single transaction.
 *
 * Usage: npm --workspace=agent run setup:ensv2
 */
async function main() {
  const config = loadConfig();
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  const resolverAddr = config.ensPermissionedResolverAddress;
  const ensChainId = config.ensNetwork === "mainnet" ? 1 : 11155111;

  if (!resolverAddr || resolverAddr === ethers.ZeroAddress) {
    throw new Error(
      "Missing ENS_PERMISSIONED_RESOLVER_ADDRESS in .env. Deploy your PermissionedResolver proxy via ENSv2 VerifiableFactory first."
    );
  }
  if (!config.ensAgentPrivateKey || !config.ensAgentPrivateKey.startsWith("0x")) {
    throw new Error("Missing ENS_AGENT_PRIVATE_KEY in .env.");
  }
  if (!config.loanBookAddress) {
    throw new Error("Missing LOANBOOK_ADDRESS in .env. Deploy LoanBook.sol first.");
  }

  const net = ethers.Network.from(ensChainId);
  const provider = new ethers.JsonRpcProvider(config.ensRpcUrl, net, { staticNetwork: net });
  const agentWallet = new ethers.Wallet(config.ensAgentPrivateKey, provider);

  // Step 1: Admin grants ONLY scoped ROLE_SET_TEXT to agent signer via EAC
  if (adminKey && adminKey.startsWith("0x") && adminKey.length === 66) {
    const admin = new ethers.Wallet(adminKey, provider);
    const resolver = new ethers.Contract(resolverAddr, ENSV2_PERMISSIONED_RESOLVER_ABI, admin);
    const ROLE_SET_TEXT = 1n;
    const ROOT_RESOURCE = 0n;

    const alreadyGranted = await resolver.hasRoles(
      ROOT_RESOURCE,
      ROLE_SET_TEXT,
      agentWallet.address
    );
    if (!alreadyGranted) {
      console.log(
        `[ko-rema] Granting scoped EAC ROLE_SET_TEXT to agent ${agentWallet.address} on ${resolverAddr}...`
      );
      const tx = await resolver.grantRoles(ROOT_RESOURCE, ROLE_SET_TEXT, agentWallet.address);
      const rc = await tx.wait();
      console.log(`[ko-rema] EAC grant tx confirmed: ${rc?.hash ?? tx.hash}`);
    } else {
      console.log(`[ko-rema] Agent ${agentWallet.address} already holds scoped EAC ROLE_SET_TEXT.`);
    }
  }

  // Step 2: Publish live ENSv2 identity & market discovery records via scoped agent key
  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: ensChainId,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: resolverAddr,
    agentPrivateKey: config.ensAgentPrivateKey,
  });

  console.log(`[ko-rema] Publishing ${config.agentEnsName} (${encodeDnsName(config.agentEnsName)})...`);
  const agentRes = await ens.publishAgentIdentity({
    ensName: config.agentEnsName,
    hederaAccount: config.hederaAccountId,
    hcsTopic: config.agentHcsTopicId || config.markets.hbarx.hcsTopicId,
    loansUnderwritten: "0",
    attacksBlocked: "0",
    badDebtUsdc: "0.00",
    strategyModel: `${config.llmProvider}:${
      config.llmProvider === "gemini" ? config.geminiModel : config.openaiModel
    }`,
  });
  console.log("[ko-rema] Agent ENSv2 tx:", agentRes?.txHash);

  for (const key of ["hbarx", "hbar", "sauce"] as MarketKey[]) {
    const m = config.markets[key];
    const res = await ens.publishMarketRecords({
      ensName: m.ensName,
      loanbook: config.loanBookAddress,
      hcsTopic: m.hcsTopicId,
      haircut: "pending-sync",
      maxLTV: "pending-sync",
      capacity: "pending-sync",
      status: "active",
    });
    console.log(`[ko-rema] Published ${m.ensName} tx:`, res?.txHash);
  }
}

main().catch((err) => {
  console.error("[ko-rema/setup-ensv2] Failed:", err);
  process.exit(1);
});
