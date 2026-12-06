import { ethers } from "ethers";
import {
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  ENSV2_VERIFIABLE_FACTORY_ABI,
} from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import {
  encodeDnsName,
  ENSV2_REGISTRY_ABI,
  EnsV2Adapter,
  REGISTRY_ROLE_REGISTRAR,
} from "../agent/src/adapters/ensv2.js";
import { borrowerLabel } from "../agent/src/adapters/policy.js";
import {
  ALL_ROLES,
  ENSV2_ERRORS,
  readManifest,
  reverts,
  retry,
  send,
  sepoliaProvider,
  SUBNAME_ROLES,
  USER_REGISTRY_IMPL,
  writeManifest,
} from "./_ensv2-tx.js";

/**
 * Borrower credit names: <first 10 hex of address>.borrowers.ko-rema.eth (idempotent).
 *
 * Admin key:
 *   1. Deploys a UserRegistry for borrowers.ko-rema.eth through the VerifiableFactory.
 *   2. Grants the agent key ONLY ROLE_REGISTRAR (RegistryRolesLib nybble 0) on that registry.
 *   3. Registers borrowers.ko-rema.eth in the ko-rema.eth UserRegistry with that subregistry and
 *      the main PermissionedResolver, and links the child registry back to its parent.
 * Agent key (no admin key from here on):
 *   4. Proves the agent cannot register under ko-rema.eth, cannot repoint or unregister names,
 *      and cannot grant itself more roles.
 *   5. Registers the test borrower's credit name through EnsV2Adapter.ensureBorrowerName and
 *      writes one credit record through recordBorrowerOutcome.
 *
 * Usage: npm --workspace=agent run setup:borrowers [-- 0xBorrowerAddress]
 */
const TEST_BORROWER = process.argv[2] || "0xb2157a3d50501F45E32C3a435916C703F4C26B94";

async function main() {
  const config = loadConfig();
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  if (!adminKey.startsWith("0x") || adminKey.length !== 66) throw new Error("Missing ENS_ADMIN_PRIVATE_KEY");
  if (!config.ensAgentPrivateKey) throw new Error("Missing ENS_AGENT_PRIVATE_KEY");

  const provider = sepoliaProvider(config.ensRpcUrl);
  const admin = new ethers.Wallet(adminKey, provider);
  const agent = new ethers.Wallet(config.ensAgentPrivateKey, provider);
  const manifest = readManifest();
  const root = config.ensRootDomain || "ko-rema.eth";
  const borrowersName = `borrowers.${root}`;
  const mainResolver: string = manifest.permissionedResolverProxy;
  const koRemaRegistryAddr: string = manifest.koRemaUserRegistry;
  const txs: Record<string, string> = {};
  const regAbi = [...ENSV2_REGISTRY_ABI, ...ENSV2_ERRORS, "function unregister(uint256 anyId)"];

  const factory = new ethers.Contract(ENSV2_SEPOLIA_CONTRACTS.verifiableFactory, ENSV2_VERIFIABLE_FACTORY_ABI, admin);

  // ---- 1. UserRegistry for borrowers.ko-rema.eth ----
  const salt = BigInt(ethers.id(`ko-rema-ensv2-borrowers-registry-${admin.address}`));
  const borrowersRegistryAddr: string = await retry("predict", () => factory.predictProxyAddress(admin.address, salt));
  if ((await retry("getCode", () => provider.getCode(borrowersRegistryAddr))) === "0x") {
    const initData = new ethers.Interface([
      "function initialize((address account, uint256 roleBitmap)[] grants)",
    ]).encodeFunctionData("initialize", [
      [
        { account: admin.address, roleBitmap: ALL_ROLES },
        { account: agent.address, roleBitmap: REGISTRY_ROLE_REGISTRAR },
      ],
    ]);
    txs.deployBorrowersRegistry = await send("deploy borrowers UserRegistry", () =>
      factory.deployProxy(USER_REGISTRY_IMPL, salt, initData)
    );
  } else {
    console.log(`[ko-rema/borrowers] borrowers registry already at ${borrowersRegistryAddr}`);
  }
  console.log(`[ko-rema/borrowers] impl=${await retry("verify", () => factory.verifyContract(borrowersRegistryAddr))}`);
  const borrowersRegistry = new ethers.Contract(borrowersRegistryAddr, regAbi, admin);

  // ---- 2. Agent gets exactly ROLE_REGISTRAR at root, nothing else ----
  let agentRoles = BigInt(await retry("roles", () => borrowersRegistry.roles(0n, agent.address)));
  if (agentRoles !== REGISTRY_ROLE_REGISTRAR) {
    const extra = agentRoles & ~REGISTRY_ROLE_REGISTRAR;
    if (extra) txs.revokeExtra = await send("revoke extra agent roles", () => borrowersRegistry.revokeRootRoles(extra, agent.address));
    if (!(agentRoles & REGISTRY_ROLE_REGISTRAR)) {
      txs.grantRegistrar = await send("grant agent ROLE_REGISTRAR", () =>
        borrowersRegistry.grantRootRoles(REGISTRY_ROLE_REGISTRAR, agent.address)
      );
    }
    agentRoles = BigInt(await retry("roles", () => borrowersRegistry.roles(0n, agent.address)));
  }
  console.log(`[ko-rema/borrowers] agent root roles on borrowers registry = ${agentRoles} (ROLE_REGISTRAR = 1)`);

  // ---- 3. borrowers.ko-rema.eth in the ko-rema.eth registry + parent link ----
  const koRemaRegistry = new ethers.Contract(koRemaRegistryAddr, regAbi, admin);
  const ethRegistry = new ethers.Contract(manifest.ethRegistry, ENSV2_REGISTRY_ABI, provider);
  const parentState = await retry("parent", () => ethRegistry.getState(BigInt(ethers.id("ko-rema"))));
  const state = await retry("state", () => koRemaRegistry.getState(BigInt(ethers.id("borrowers"))));
  if (Number(state.status) !== 2) {
    await koRemaRegistry.register.staticCall("borrowers", admin.address, borrowersRegistryAddr, mainResolver, SUBNAME_ROLES, BigInt(parentState.expiry));
    txs.registerBorrowers = await send(`register ${borrowersName}`, () =>
      koRemaRegistry.register("borrowers", admin.address, borrowersRegistryAddr, mainResolver, SUBNAME_ROLES, BigInt(parentState.expiry))
    );
  } else {
    const sub: string = await koRemaRegistry.getSubregistry("borrowers");
    if (sub.toLowerCase() !== borrowersRegistryAddr.toLowerCase()) {
      txs.setSubregistry = await send("set borrowers subregistry", () =>
        koRemaRegistry.setSubregistry(BigInt(state.tokenId), borrowersRegistryAddr)
      );
    }
    // scope:agent-roles moves borrowers.<root> to the admin only owner resolver; keep it there.
    const borrowersResolver: string = manifest.ownerResolver || mainResolver;
    const res: string = await koRemaRegistry.getResolver("borrowers");
    if (res.toLowerCase() !== borrowersResolver.toLowerCase()) {
      txs.setResolver = await send("set borrowers resolver", () => koRemaRegistry.setResolver(BigInt(state.tokenId), borrowersResolver));
    }
    console.log(`[ko-rema/borrowers] ${borrowersName} already registered`);
  }
  const [parent, parentLabel] = await retry("getParent", () => borrowersRegistry.getParent());
  if (parent.toLowerCase() !== koRemaRegistryAddr.toLowerCase() || parentLabel !== "borrowers") {
    txs.setParent = await send("setParent", () => borrowersRegistry.setParent(koRemaRegistryAddr, "borrowers"));
  }

  // ---- 4. Proofs with the agent key ----
  const asAgentKoRema = new ethers.Contract(koRemaRegistryAddr, regAbi, agent);
  const asAgentBorrowers = new ethers.Contract(borrowersRegistryAddr, regAbi, agent);
  const far = BigInt(parentState.expiry);
  const proofs: Record<string, { reverted: boolean; reason: string }> = {
    registerUnderKoRema: await reverts(() =>
      asAgentKoRema.register.staticCall("evil", agent.address, ethers.ZeroAddress, mainResolver, 0n, far)
    ),
    repointAgentName: await reverts(() =>
      asAgentKoRema.setResolver.staticCall(BigInt(ethers.id("agent")), agent.address)
    ),
    repointBorrowersSubtree: await reverts(() =>
      asAgentKoRema.setSubregistry.staticCall(BigInt(ethers.id("borrowers")), agent.address)
    ),
    grantSelfMoreRoles: await reverts(() => asAgentBorrowers.grantRootRoles.staticCall(ALL_ROLES, agent.address)),
    unregisterBorrowerName: await reverts(() =>
      asAgentBorrowers.unregister.staticCall(BigInt(ethers.id(borrowerLabel(TEST_BORROWER))))
    ),
    repointBorrowerName: await reverts(() =>
      asAgentBorrowers.setResolver.staticCall(BigInt(ethers.id(borrowerLabel(TEST_BORROWER))), agent.address)
    ),
  };
  const resolverAsAgent = new ethers.Contract(mainResolver, [...ENSV2_PERMISSIONED_RESOLVER_ABI, ...ENSV2_ERRORS], agent);
  proofs.setAddrOnMainResolver = await reverts(() =>
    resolverAsAgent.setAddress.staticCall(encodeDnsName(`${borrowerLabel(TEST_BORROWER)}.${borrowersName}`), 60, agent.address)
  );
  const registerCheck = await reverts(() =>
    asAgentBorrowers.register.staticCall("proofonly", agent.address, ethers.ZeroAddress, mainResolver, 0n, far)
  );
  for (const [k, v] of Object.entries(proofs)) {
    console.log(`[ko-rema/borrowers] PROOF agent ${k}: reverted=${v.reverted} ${v.reason}`);
    if (!v.reverted) throw new Error(`Agent key can ${k}. Stop.`);
  }
  console.log(`[ko-rema/borrowers] PROOF agent register under ${borrowersName} (staticCall): allowed=${!registerCheck.reverted} ${registerCheck.reason}`);
  if (registerCheck.reverted) throw new Error("Agent cannot register borrower names.");

  // ---- 5. Runtime path with the AGENT key only ----
  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: 11155111,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: config.ensPermissionedResolverAddress,
    agentPrivateKey: config.ensAgentPrivateKey,
    rootDomain: root,
  });
  console.log(`[ko-rema/borrowers] discovered borrowers registry by name walk = ${await ens.getBorrowersRegistry()}`);
  const before = await ens.readBorrowerCredit(TEST_BORROWER);
  console.log("[ko-rema/borrowers] credit before", before);
  let recordTx: string | null = null;
  let registerTx: string | null = null;
  if (!before.exists || !before.lastLoan) {
    // Registers the name (agent key, ROLE_REGISTRAR) and writes the first credit records.
    const res = await ens.recordBorrowerOutcome(TEST_BORROWER, "opened", "setup-demo");
    recordTx = res.recordTxHash;
    registerTx = res.registerTxHash;
    console.log("[ko-rema/borrowers] recordBorrowerOutcome(opened)", res);
  }
  const name = await ens.ensureBorrowerName(TEST_BORROWER);
  const owner = await retry("ownerOf", async () => {
    const st = await borrowersRegistry.getState(BigInt(ethers.id(borrowerLabel(TEST_BORROWER))));
    return borrowersRegistry.ownerOf(BigInt(st.tokenId)) as Promise<string>;
  });
  console.log(`[ko-rema/borrowers] ${name} owner = ${owner}`);
  if (owner.toLowerCase() !== TEST_BORROWER.toLowerCase()) throw new Error("credit name is not owned by the borrower");

  const ur = new ethers.Contract(config.ensUniversalResolverAddress, ENSV2_UNIVERSAL_RESOLVER_ABI, provider);
  const [found] = await retry("findResolver", () => ur.findResolver(encodeDnsName(name)));
  console.log(`[ko-rema/borrowers] UR.findResolver(${name}) = ${found}`);
  const fresh = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: 11155111,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: "",
    agentPrivateKey: "",
    rootDomain: root,
  });
  const after = await fresh.readBorrowerCredit(TEST_BORROWER);
  console.log("[ko-rema/borrowers] credit read back through UR", after);

  writeManifest({
    borrowersName,
    borrowersRegistry: borrowersRegistryAddr,
    borrowersAgentRole: "ROLE_REGISTRAR (1) only",
    borrowersTxs: { ...(manifest.borrowersTxs ?? {}), ...txs },
    borrowerProof: {
      ...Object.fromEntries(Object.entries(proofs).map(([k, v]) => [`agentCannot_${k}`, v.reverted])),
      agentCanRegisterBorrower: !registerCheck.reverted,
    },
    testBorrower: {
      address: TEST_BORROWER,
      name,
      owner,
      registerTxByAgent: registerTx ?? manifest.testBorrower?.registerTxByAgent ?? null,
      recordTxByAgent: recordTx ?? manifest.testBorrower?.recordTxByAgent ?? null,
      credit: after,
    },
  });
  console.log("[ko-rema/borrowers] admin txs", txs);
}

main().catch((err) => {
  console.error("[ko-rema/setup-borrowers] Failed:", err?.shortMessage ?? err);
  process.exit(1);
});
