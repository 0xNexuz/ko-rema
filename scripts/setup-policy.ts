import { ethers } from "ethers";
import {
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  ENSV2_VERIFIABLE_FACTORY_ABI,
} from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { encodeDnsName, ENSV2_REGISTRY_ABI, EnsV2Adapter } from "../agent/src/adapters/ensv2.js";
import { POLICY_TEXT_KEY, policyRecordEntries } from "../agent/src/adapters/policy.js";
import {
  ALL_ROLES,
  ENSV2_ERRORS,
  readManifest,
  reverts,
  retry,
  send,
  sepoliaProvider,
  SUBNAME_ROLES,
  writeManifest,
} from "./_ensv2-tx.js";

/**
 * The agent's rulebook: policy.ko-rema.eth (admin key, idempotent).
 *
 *   1. Deploys a SEPARATE PermissionedResolver through the ENSv2 VerifiableFactory where only the
 *      admin holds roles. The agent key gets nothing.
 *   2. Registers policy.ko-rema.eth in the ko-rema.eth UserRegistry, pointing at that resolver.
 *   3. Writes the ko-rema.* limits and the plain words ko-rema.policy record.
 *   4. Proves the agent key cannot write: staticCall setText from the agent reverts, and the
 *      agent holds no root roles on the policy resolver.
 *   5. Reads every record back through the UniversalResolver, and through EnsV2Adapter.readPolicy().
 *
 * Usage: npm --workspace=agent run setup:policy
 */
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
  const policyName = `policy.${root}`;
  const txs: Record<string, string> = {};

  const factory = new ethers.Contract(ENSV2_SEPOLIA_CONTRACTS.verifiableFactory, ENSV2_VERIFIABLE_FACTORY_ABI, admin);
  const resolverIface = new ethers.Interface([...ENSV2_PERMISSIONED_RESOLVER_ABI, ...ENSV2_ERRORS]);

  // ---- 1. Policy resolver, admin only ----
  const salt = BigInt(ethers.id(`ko-rema-ensv2-policy-resolver-${admin.address}`));
  const policyResolverAddr: string = await retry("predict", () => factory.predictProxyAddress(admin.address, salt));
  if ((await retry("getCode", () => provider.getCode(policyResolverAddr))) === "0x") {
    const initData = resolverIface.encodeFunctionData("initialize", [
      [{ account: admin.address, roleBitmap: ALL_ROLES }],
      [],
    ]);
    txs.deployPolicyResolver = await send("deploy policy PermissionedResolver", () =>
      factory.deployProxy(ENSV2_SEPOLIA_CONTRACTS.permissionedResolverImpl, salt, initData)
    );
  } else {
    console.log(`[ko-rema/policy] policy resolver already at ${policyResolverAddr}`);
  }
  const impl: string = await retry("verify", () => factory.verifyContract(policyResolverAddr));
  console.log(`[ko-rema/policy] policy resolver ${policyResolverAddr} impl=${impl}`);

  const policyResolver = new ethers.Contract(policyResolverAddr, resolverIface, admin);

  // Strip any role the agent might hold (never granted; this keeps the script a guarantee).
  const agentRootRoles = await retry("roles", () =>
    new ethers.Contract(policyResolverAddr, ["function roles(uint256,address) view returns (uint256)"], provider).roles(0n, agent.address)
  );
  if (BigInt(agentRootRoles) !== 0n) {
    txs.revokeAgent = await send("revoke agent roles on policy resolver", () =>
      policyResolver.revokeRootRoles(BigInt(agentRootRoles), agent.address)
    );
  }

  // ---- 2. policy.ko-rema.eth in the ko-rema.eth UserRegistry ----
  const koRemaRegistryAddr: string = manifest.koRemaUserRegistry;
  if (!ethers.isAddress(koRemaRegistryAddr)) throw new Error("koRemaUserRegistry missing; run register:ensv2 first");
  const koRemaRegistry = new ethers.Contract(koRemaRegistryAddr, [...ENSV2_REGISTRY_ABI, ...ENSV2_ERRORS], admin);
  const ethRegistry = new ethers.Contract(manifest.ethRegistry, ENSV2_REGISTRY_ABI, provider);
  const parentState = await retry("parent state", () => ethRegistry.getState(BigInt(ethers.id("ko-rema"))));
  const state = await retry("policy state", () => koRemaRegistry.getState(BigInt(ethers.id("policy"))));
  if (Number(state.status) !== 2) {
    await koRemaRegistry.register.staticCall("policy", admin.address, ethers.ZeroAddress, policyResolverAddr, SUBNAME_ROLES, BigInt(parentState.expiry));
    txs.registerPolicy = await send(`register ${policyName}`, () =>
      koRemaRegistry.register("policy", admin.address, ethers.ZeroAddress, policyResolverAddr, SUBNAME_ROLES, BigInt(parentState.expiry))
    );
  } else {
    const current: string = await retry("getResolver", () => koRemaRegistry.getResolver("policy"));
    if (current.toLowerCase() !== policyResolverAddr.toLowerCase()) {
      txs.setPolicyResolver = await send("repoint policy resolver", () =>
        koRemaRegistry.setResolver(BigInt(state.tokenId), policyResolverAddr)
      );
    } else {
      console.log(`[ko-rema/policy] ${policyName} already registered`);
    }
  }

  // ---- 3. Records (only the ones that differ) ----
  const dns = encodeDnsName(policyName);
  const node = ethers.namehash(policyName);
  const textIface = new ethers.Interface(["function text(bytes32 node, string key) view returns (string)"]);
  // ENSv2 PermissionedResolver answers reads through resolve(name, data) (ENSIP-10), not text().
  const reader = new ethers.Contract(policyResolverAddr, ["function resolve(bytes,bytes) view returns (bytes)"], provider);
  const entries = policyRecordEntries();
  const changed: Array<[string, string]> = [];
  for (const [k, v] of entries) {
    const raw: string = await retry(`text ${k}`, () => reader.resolve(dns, textIface.encodeFunctionData("text", [node, k])));
    const cur = raw && raw !== "0x" ? String(textIface.decodeFunctionResult("text", raw)[0]) : "";
    if (cur !== v) changed.push([k, v]);
  }
  if (changed.length) {
    const calls = changed.map(([k, v]) => resolverIface.encodeFunctionData("setText", [dns, k, v]));
    txs.setPolicyRecords = await send(`set ${changed.length} policy records`, () => policyResolver.multicall(calls));
  } else {
    console.log("[ko-rema/policy] all policy records already set");
  }

  // ---- 4. Proof: the agent key cannot touch the rulebook ----
  const asAgent = new ethers.Contract(policyResolverAddr, resolverIface, agent);
  const agentHasText: boolean = await asAgent.hasRootRoles(ENSV2_SEPOLIA_CONTRACTS.roleSetText, agent.address);
  const agentRoles = await retry("roles", () =>
    new ethers.Contract(policyResolverAddr, ["function roles(uint256,address) view returns (uint256)"], provider).roles(0n, agent.address)
  );
  const textProof = await reverts(() => asAgent.setText.staticCall(dns, "ko-rema.maxDivergenceBps", "9999"));
  const multiProof = await reverts(() =>
    asAgent.multicall.staticCall([resolverIface.encodeFunctionData("setText", [dns, "ko-rema.perLoanCapUsdc", "1000000"])])
  );
  const regProof = await reverts(() =>
    new ethers.Contract(koRemaRegistryAddr, [...ENSV2_REGISTRY_ABI, ...ENSV2_ERRORS], agent).setResolver.staticCall(
      BigInt(ethers.id("policy")),
      agent.address
    )
  );
  console.log(`[ko-rema/policy] PROOF agent ${agent.address} root roles on policy resolver = ${agentRoles} (ROLE_SET_TEXT=${agentHasText})`);
  console.log(`[ko-rema/policy] PROOF agent setText(${policyName}) reverted=${textProof.reverted} ${textProof.reason}`);
  console.log(`[ko-rema/policy] PROOF agent multicall(setText) reverted=${multiProof.reverted} ${multiProof.reason}`);
  console.log(`[ko-rema/policy] PROOF agent repoint policy resolver reverted=${regProof.reverted} ${regProof.reason}`);
  if (!textProof.reverted || !multiProof.reverted || !regProof.reverted || agentHasText) {
    throw new Error("Agent key can write the rulebook. Stop.");
  }

  // ---- 5. Read back by name through the UniversalResolver ----
  const ur = new ethers.Contract(config.ensUniversalResolverAddress, ENSV2_UNIVERSAL_RESOLVER_ABI, provider);
  const [found] = await retry("findResolver", () => ur.findResolver(dns));
  console.log(`[ko-rema/policy] UR.findResolver(${policyName}) = ${found}`);
  if (found.toLowerCase() !== policyResolverAddr.toLowerCase()) throw new Error("UR does not route policy name to policy resolver");
  const checks: Record<string, string> = {};
  for (const [k] of entries) {
    const [raw] = await retry(`UR text ${k}`, () => ur.resolve(dns, textIface.encodeFunctionData("text", [node, k])));
    const [v] = textIface.decodeFunctionResult("text", raw);
    if (k !== POLICY_TEXT_KEY) console.log(`[ko-rema/policy] UR ${k} = ${v}`);
    checks[k] = k === POLICY_TEXT_KEY ? `${String(v).length} chars` : String(v);
  }

  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: 11155111,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: config.ensPermissionedResolverAddress,
    agentPrivateKey: "",
    rootDomain: root,
  });
  const policy = await ens.readPolicy();
  console.log(`[ko-rema/policy] EnsV2Adapter.readPolicy() source=${policy.source}`, {
    ...policy,
    policyText: `${policy.policyText.length} chars`,
  });

  writeManifest({
    policyName,
    policyResolver: policyResolverAddr,
    policyResolverAdminOnly: true,
    policyTxs: { ...(manifest.policyTxs ?? {}), ...txs },
    policyProof: {
      agentRootRolesOnPolicyResolver: String(agentRoles),
      agentSetTextReverted: textProof.reverted,
      agentSetTextRevert: textProof.reason,
      agentRepointResolverReverted: regProof.reverted,
    },
    policyRecords: checks,
  });
  console.log("[ko-rema/policy] txs", txs);
}

main().catch((err) => {
  console.error("[ko-rema/setup-policy] Failed:", err?.shortMessage ?? err);
  process.exit(1);
});
