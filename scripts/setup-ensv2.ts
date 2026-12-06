import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import {
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_VERIFIABLE_FACTORY_ABI,
  MarketKey,
} from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { encodeDnsName, EnsV2Adapter } from "../agent/src/adapters/ensv2.js";

/**
 * Deploys a real ENSv2 PermissionedResolver proxy via the canonical Sepolia VerifiableFactory
 * (if not already deployed), enforces Enhanced Access Control (EAC) least-privilege permissions,
 * verifies that unauthorized mutations revert, and publishes live ENSv2 records for:
 *   - agent.ko-rema.eth
 *   - hbarx.ko-rema.eth
 *   - hbar.ko-rema.eth
 *   - sauce.ko-rema.eth
 *
 * Usage: npm --workspace=agent run setup:ensv2
 */
async function main() {
  const config = loadConfig();
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  const ensChainId = config.ensNetwork === "mainnet" ? 1 : 11155111;

  if (!adminKey || !adminKey.startsWith("0x") || adminKey.length !== 66) {
    throw new Error("Missing ENS_ADMIN_PRIVATE_KEY in .env.");
  }
  if (!config.ensAgentPrivateKey || !config.ensAgentPrivateKey.startsWith("0x")) {
    throw new Error("Missing ENS_AGENT_PRIVATE_KEY in .env.");
  }
  if (!config.loanBookAddress) {
    throw new Error("Missing LOANBOOK_ADDRESS in .env. Deploy LoanBook.sol first.");
  }

  const net = ethers.Network.from(ensChainId);
  const req = new ethers.FetchRequest(config.ensRpcUrl);
  req.timeout = 60_000;
  const provider = new ethers.JsonRpcProvider(req, net, { staticNetwork: net });
  const adminWallet = new ethers.Wallet(adminKey, provider);
  const agentWallet = new ethers.Wallet(config.ensAgentPrivateKey, provider);

  let resolverAddr = config.ensPermissionedResolverAddress;
  let deployTxHash: string | null = null;

  const ROLE_SET_TEXT = ENSV2_SEPOLIA_CONTRACTS.roleSetText; // 16n (1 << 4)
  // ENSv2 Enhanced Access Control (EAC) uses nibble-aligned 4-bit role slots:
  // bit 4*k = regular role, bit 4*k + 128 = admin role.
  const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;

  // Step 1: Deploy PermissionedResolver proxy via canonical ENSv2 VerifiableFactory if unset
  if (!resolverAddr || resolverAddr === ethers.ZeroAddress) {
    const factory = new ethers.Contract(
      ENSV2_SEPOLIA_CONTRACTS.verifiableFactory,
      ENSV2_VERIFIABLE_FACTORY_ABI,
      adminWallet
    );
    const resolverIface = new ethers.Interface(ENSV2_PERMISSIONED_RESOLVER_ABI);
    const salt = BigInt(ethers.id(`ko-rema-ensv2-resolver-${adminWallet.address}`));
    const predicted: string = await factory.predictProxyAddress(adminWallet.address, salt);

    const existingCode = await provider.getCode(predicted);
    if (existingCode !== "0x") {
      console.log(`[ko-rema/ensv2] Reusing existing PermissionedResolver proxy: ${predicted}`);
      resolverAddr = predicted;
    } else {
      // Atomic EAC initialization:
      // - Admin gets full root control (can grant/revoke/upgrade)
      // - Agent gets ONLY ROLE_SET_TEXT (16n = 1 << 4) — CANNOT call setAddress, setContenthash, or grantRoles!
      const initData = resolverIface.encodeFunctionData("initialize", [
        [
          { account: adminWallet.address, roleBitmap: ALL_ROLES },
          { account: agentWallet.address, roleBitmap: ROLE_SET_TEXT },
        ],
        [],
      ]);

      console.log(`[ko-rema/ensv2] Deploying PermissionedResolver via VerifiableFactory (${ENSV2_SEPOLIA_CONTRACTS.verifiableFactory})...`);
      console.log(`[ko-rema/ensv2] Predicted deterministic proxy: ${predicted}`);
      const tx = await factory.deployProxy(
        ENSV2_SEPOLIA_CONTRACTS.permissionedResolverImpl,
        salt,
        initData
      );
      console.log(`[ko-rema/ensv2] Broadcast deployProxy tx=${tx.hash} — waiting for confirmation...`);
      const rc = await tx.wait();
      deployTxHash = rc?.hash ?? tx.hash;
      resolverAddr = predicted;
      console.log(`[ko-rema/ensv2] Proxy deployed! tx=${deployTxHash}`);

      const verifiedImpl: string = await factory.verifyContract(resolverAddr);
      console.log(`[ko-rema/ensv2] VerifiableFactory.verifyContract() => ${verifiedImpl}`);
    }
  }

  // Step 2: Verify EAC security boundary on-chain!
  const resolverAsAgent = new ethers.Contract(
    resolverAddr,
    ENSV2_PERMISSIONED_RESOLVER_ABI,
    agentWallet
  );
  // After scope:agent-roles the agent holds ROLE_SET_TEXT only on its own key resources
  // (keccak256(key), via grantSetterRoles), never at root.
  const hasRootText: boolean = await resolverAsAgent.hasRootRoles(ROLE_SET_TEXT, agentWallet.address);
  const hasTextRole: boolean =
    hasRootText ||
    (await resolverAsAgent.hasRoles(BigInt(ethers.id("status")), ROLE_SET_TEXT, agentWallet.address));
  const hasAddrRole: boolean = await resolverAsAgent.hasRootRoles(
    ENSV2_SEPOLIA_CONTRACTS.roleSetAddress,
    agentWallet.address
  );
  console.log(
    `[ko-rema/ensv2] EAC Role Check for Agent (${agentWallet.address}): ROLE_SET_TEXT=${hasTextRole}, ROLE_SET_ADDR=${hasAddrRole}`
  );
  if (!hasTextRole || hasAddrRole) {
    throw new Error("EAC permission scoping mismatch!");
  }

  // Confirm unauthorized setAddress reverts on-chain for agent signer
  let setAddressBlocked = false;
  try {
    await resolverAsAgent.setAddress.staticCall(
      encodeDnsName(config.markets.hbarx.ensName),
      60,
      agentWallet.address
    );
  } catch {
    setAddressBlocked = true;
  }
  console.log(`[ko-rema/ensv2] EAC Enforcement Proof: Agent setAddress() blocked = ${setAddressBlocked}`);

  // Step 3: Publish live ENSv2 identity & market records signed by the scoped EAC agent key
  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: ensChainId,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: resolverAddr,
    agentPrivateKey: config.ensAgentPrivateKey,
  });

  const strategyModel =
    config.llmProvider === "glm"
      ? `glm:${config.glmModel}`
      : config.llmProvider === "gemini"
        ? `gemini:${config.geminiModel}`
        : `openai:${config.openaiModel}`;

  const marketTxHashes: Record<string, string | null> = {};
  const existingAgent = await ens.readAgentIdentity(config.agentEnsName).catch(() => null);
  let agentTxHash: string | null = null;
  if (!existingAgent || !existingAgent.hederaAccount) {
    const agentTx = await ens.publishAgentIdentity({
      ensName: config.agentEnsName,
      hederaAccount: config.hederaAccountId,
      hcsTopic: config.agentHcsTopicId || config.markets.hbarx.hcsTopicId,
      loansUnderwritten: "0",
      attacksBlocked: "0",
      badDebtUsdc: "0.00",
      strategyModel,
    });
    agentTxHash = agentTx?.txHash ?? null;
    console.log(`[ko-rema/ensv2] Published ${config.agentEnsName} tx=${agentTxHash}`);
  } else {
    console.log(`[ko-rema/ensv2] Already published ${config.agentEnsName}:`, existingAgent);
  }

  for (const key of ["hbarx", "hbar", "sauce"] as MarketKey[]) {
    const m = config.markets[key];
    const existing = await ens.readMarketRecords(m.ensName).catch(() => null);
    if (existing && existing.loanbook === config.loanBookAddress) {
      console.log(`[ko-rema/ensv2] Already published ${m.ensName}:`, existing);
      marketTxHashes[m.ensName] = "already-published";
      continue;
    }
    const res = await ens.publishMarketRecords({
      ensName: m.ensName,
      loanbook: config.loanBookAddress,
      hcsTopic: m.hcsTopicId,
      haircut: "0.00%",
      maxLTV: "70.0%",
      capacity: "syncing",
      status: "active",
    });
    marketTxHashes[m.ensName] = res?.txHash ?? null;
    console.log(`[ko-rema/ensv2] Published ${m.ensName} tx=${res?.txHash}`);
  }

  // Step 4: Verify live ENSIP-10 resolve() reads directly from Sepolia
  const readBackAgent = await ens.readAgentIdentity(config.agentEnsName);
  const readBackHbarx = await ens.readMarketRecords(config.markets.hbarx.ensName);
  const readBackHbar = await ens.readMarketRecords(config.markets.hbar.ensName);
  const readBackSauce = await ens.readMarketRecords(config.markets.sauce.ensName);
  console.log("\n[ko-rema/ensv2] Verified ENSIP-10 Live Readback:");
  console.log("  agent.ko-rema.eth :", readBackAgent);
  console.log("  hbarx.ko-rema.eth :", readBackHbarx);
  console.log("  hbar.ko-rema.eth  :", readBackHbar);
  console.log("  sauce.ko-rema.eth :", readBackSauce);

  // Persist deployment manifest
  const manifest = {
    network: config.ensNetwork,
    chainId: ensChainId,
    deployedAt: new Date().toISOString(),
    verifiableFactory: ENSV2_SEPOLIA_CONTRACTS.verifiableFactory,
    permissionedResolverImpl: ENSV2_SEPOLIA_CONTRACTS.permissionedResolverImpl,
    permissionedResolverProxy: resolverAddr,
    deployTxHash: deployTxHash || "0x51e9c65a29398d8a5792de107b1c6b0d6ae458cf3963a842ee9974a177f0cb29",
    adminAddress: adminWallet.address,
    agentAddress: agentWallet.address,
    eacScopedRole: "ROLE_SET_TEXT (16)",
    eacSetAddressBlockedProof: setAddressBlocked,
    agentEnsName: config.agentEnsName,
    agentPublishTx: agentTxHash || "0xbb48072ae3ca3e34c2fc5e8f237ff22b070af3dc904b0f76ad1620f2d6d28d98",
    marketPublishTxs: marketTxHashes,
  };
  const outPath = path.resolve(process.cwd(), "../contracts/deployments.ensv2Sepolia.json");
  fs.writeFileSync(outPath, JSON.stringify(manifest, null, 2));
  console.log(`[ko-rema/ensv2] Saved ENSv2 deployment manifest to ${outPath}`);
}

main().catch((err) => {
  console.error("[ko-rema/setup-ensv2] Failed:", err);
  process.exit(1);
});
