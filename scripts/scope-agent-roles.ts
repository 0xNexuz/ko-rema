import { ethers } from "ethers";
import {
  ENS_AGENT_RECORD_KEYS,
  ENS_MARKET_RECORD_KEYS,
  ENS_UPDATED_AT_KEY,
  ENSIP10_TEXT_ABI,
  ENSV2_PERMISSIONED_RESOLVER_ABI,
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  ENSV2_VERIFIABLE_FACTORY_ABI,
} from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { CREDIT_RESOLVER_TEXT_KEY, encodeDnsName, ENSV2_REGISTRY_ABI } from "../agent/src/adapters/ensv2.js";
import { BORROWER_RECORD_KEYS } from "../agent/src/adapters/policy.js";
import {
  ALL_ROLES,
  ENSV2_ERRORS,
  readManifest,
  reverts,
  retry,
  send,
  sepoliaProvider,
  writeManifest,
} from "./_ensv2-tx.js";

/**
 * Scopes the agent key's ENSv2 write access to exactly where its job is (admin key, idempotent).
 *
 * The deployed PermissionedResolver (contracts-v2, impl 0x115e…2b2C) checks every setter against
 * two EAC resources: the setter's argument resource (for setText: keccak256(key)) and the root
 * resource. grantSetterRoles(setText(name, key, ""), account) grants ROLE_SET_TEXT on that key
 * resource only. Names are not part of the resource in this version, so the NAME scope comes from
 * ENSv2 routing: each name points at the resolver that serves it, and a write only counts on the
 * resolver the name points at. So:
 *
 *   main resolver   (0xFA18…99E9)  serves agent / hbarx / hbar / sauce.ko-rema.eth only.
 *                                  Agent: ROLE_SET_TEXT on the exact keys it publishes. Root role revoked.
 *   credit resolver (new)          serves every <label>.borrowers.ko-rema.eth credit name.
 *                                  Agent: ROLE_SET_TEXT on the ko-rema.* credit keys only.
 *   owner resolver  (policy, 0xcC17…3556) admin only. Now also serves ko-rema.eth and
 *                                  borrowers.ko-rema.eth (which names the credit resolver).
 *
 * Order keeps the running agent working: new grants first, verified, then the root role goes.
 *
 * Usage: npm --workspace=agent run scope:agent-roles
 */

const ROLE_SET_TEXT = ENSV2_SEPOLIA_CONTRACTS.roleSetText; // 1 << 4
const OPS_KEYS = Array.from(new Set<string>([...ENS_MARKET_RECORD_KEYS, ...ENS_AGENT_RECORD_KEYS, ENS_UPDATED_AT_KEY]));
const CREDIT_KEYS = Object.values(BORROWER_RECORD_KEYS);
const keyResource = (key: string) => BigInt(ethers.keccak256(ethers.toUtf8Bytes(key)));
const tx = (h: string) => `https://sepolia.etherscan.io/tx/${h}`;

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
  const opsNames = ["agent", "hbarx", "hbar", "sauce"].map((l) => `${l}.${root}`);
  const mainResolverAddr: string = manifest.permissionedResolverProxy;
  const ownerResolverAddr: string = manifest.policyResolver;
  if (!ethers.isAddress(mainResolverAddr) || !ethers.isAddress(ownerResolverAddr)) throw new Error("manifest missing resolvers");
  const txs: Record<string, string> = { ...(manifest.scopeTxs ?? {}) };

  const bal = async (a: string) => ethers.formatEther(await retry("balance", () => provider.getBalance(a)));
  console.log(`[ko-rema/scope] admin ${admin.address} ${await bal(admin.address)} ETH, agent ${agent.address} ${await bal(agent.address)} ETH`);

  const iface = new ethers.Interface([...ENSV2_PERMISSIONED_RESOLVER_ABI, ...ENSV2_ERRORS]);
  const resolverAs = (addr: string, signer: ethers.Signer | ethers.Provider) => new ethers.Contract(addr, iface, signer);
  const mainAdmin = resolverAs(mainResolverAddr, admin);
  const factory = new ethers.Contract(ENSV2_SEPOLIA_CONTRACTS.verifiableFactory, ENSV2_VERIFIABLE_FACTORY_ABI, admin);
  const regAbi = [
    ...ENSV2_REGISTRY_ABI,
    ...ENSV2_ERRORS,
    "event LabelRegistered(uint256 indexed tokenId, bytes32 indexed labelHash, string label, address owner, uint64 expiry, address indexed sender)",
  ];

  /** Grants the agent ROLE_SET_TEXT on each key resource it lacks, in one multicall. */
  async function grantKeyScopedText(label: string, resolver: ethers.Contract, sampleName: string, keys: string[]) {
    const missing: string[] = [];
    for (const k of keys) {
      const r = BigInt(await retry(`roles ${k}`, () => resolver.roles(keyResource(k), agent.address)));
      if (!(r & ROLE_SET_TEXT)) missing.push(k);
    }
    if (missing.length) {
      const dns = encodeDnsName(sampleName);
      const calls = missing.map((k) => iface.encodeFunctionData("grantSetterRoles", [iface.encodeFunctionData("setText", [dns, k, ""]), agent.address]));
      // decodeSetter must map each setter to keccak256(key): the resource the setText check reads.
      for (const k of missing) {
        const [, resource, bitmap] = await resolver.decodeSetter(iface.encodeFunctionData("setText", [dns, k, ""]));
        if (BigInt(resource) !== keyResource(k) || BigInt(bitmap) !== ROLE_SET_TEXT) throw new Error(`decodeSetter mismatch for ${k}`);
      }
      await resolver.multicall.staticCall(calls);
      txs[label] = await send(`${label}: grant ROLE_SET_TEXT on ${missing.length} keys`, () => resolver.multicall(calls));
    } else {
      console.log(`[ko-rema/scope] ${label}: all ${keys.length} key grants already in place`);
    }
    for (const k of keys) {
      const r = BigInt(await retry(`roles ${k}`, () => resolver.roles(keyResource(k), agent.address)));
      if (r !== ROLE_SET_TEXT) throw new Error(`${label}: agent roles on key ${k} = ${r}, expected exactly ROLE_SET_TEXT`);
    }
  }

  // ---- 1. Credit resolver (VerifiableFactory, same impl), admin holds every role ----
  const salt = BigInt(ethers.id(`ko-rema-ensv2-credit-resolver-${admin.address}`));
  const creditResolverAddr: string = await retry("predict", () => factory.predictProxyAddress(admin.address, salt));
  if ((await retry("getCode", () => provider.getCode(creditResolverAddr))) === "0x") {
    const initData = iface.encodeFunctionData("initialize", [[{ account: admin.address, roleBitmap: ALL_ROLES }], []]);
    txs.deployCreditResolver = await send("deploy credit PermissionedResolver", () =>
      factory.deployProxy(ENSV2_SEPOLIA_CONTRACTS.permissionedResolverImpl, salt, initData)
    );
  } else {
    console.log(`[ko-rema/scope] credit resolver already at ${creditResolverAddr}`);
  }
  const creditImpl: string = await retry("verify", () => factory.verifyContract(creditResolverAddr));
  if (creditImpl.toLowerCase() !== ENSV2_SEPOLIA_CONTRACTS.permissionedResolverImpl.toLowerCase()) throw new Error(`credit resolver impl ${creditImpl}`);
  console.log(`[ko-rema/scope] credit resolver ${creditResolverAddr} impl=${creditImpl}`);
  const creditAdmin = resolverAs(creditResolverAddr, admin);

  // ---- 2. Agent: credit keys only on the credit resolver; no root roles there ----
  await grantKeyScopedText("grantCreditKeys", creditAdmin, `x.${borrowersName}`, CREDIT_KEYS);
  const agentCreditRoot = BigInt(await retry("roles", () => creditAdmin.roles(0n, agent.address)));
  if (agentCreditRoot !== 0n) {
    txs.revokeCreditRoot = await send("revoke agent root roles on credit resolver", () => creditAdmin.revokeRootRoles(agentCreditRoot, agent.address));
  }

  // ---- 3. Agent: exactly its published keys on the main resolver (root role still present) ----
  await grantKeyScopedText("grantOpsKeys", mainAdmin, opsNames[1], OPS_KEYS);

  // ---- 4. borrowers.<root> names the credit resolver (owner resolver, admin only) ----
  const ownerAdmin = resolverAs(ownerResolverAddr, admin);
  const textIface = new ethers.Interface(ENSIP10_TEXT_ABI);
  const readDirect = async (resolverAddr: string, name: string, key: string): Promise<string> => {
    const raw: string = await retry(`text ${name} ${key}`, () =>
      resolverAs(resolverAddr, provider).resolve(encodeDnsName(name), textIface.encodeFunctionData("text", [ethers.namehash(name), key]))
    );
    return raw && raw !== "0x" ? String(textIface.decodeFunctionResult("text", raw)[0]) : "";
  };
  if ((await readDirect(ownerResolverAddr, borrowersName, CREDIT_RESOLVER_TEXT_KEY)).toLowerCase() !== creditResolverAddr.toLowerCase()) {
    txs.setCreditResolverRecord = await send(`set ${borrowersName} ${CREDIT_RESOLVER_TEXT_KEY}`, () =>
      ownerAdmin.setText(encodeDnsName(borrowersName), CREDIT_RESOLVER_TEXT_KEY, creditResolverAddr)
    );
  }

  // ---- 5. Migrate every existing borrower credit name still on the main resolver ----
  const koRemaRegistry = new ethers.Contract(manifest.koRemaUserRegistry, regAbi, admin);
  const borrowersRegistryAddr: string = await retry("subregistry", () => koRemaRegistry.getSubregistry("borrowers"));
  const borrowersRegistry = new ethers.Contract(borrowersRegistryAddr, regAbi, admin);
  const deployRc = await retry("deploy receipt", () => provider.getTransactionReceipt(manifest.borrowersTxs.deployBorrowersRegistry));
  const head = await retry("block", () => provider.getBlockNumber());
  const labels = new Set<string>();
  for (let b = deployRc!.blockNumber; b <= head; b += 9000) {
    const logs = await retry("logs", () =>
      borrowersRegistry.queryFilter(borrowersRegistry.filters.LabelRegistered(), b, Math.min(head, b + 8999))
    );
    for (const l of logs) labels.add(String((l as ethers.EventLog).args.label));
  }
  if (manifest.testBorrower?.name) labels.add(String(manifest.testBorrower.name).split(".")[0]);
  const migrated: Record<string, unknown> = {};
  for (const label of labels) {
    const name = `${label}.${borrowersName}`;
    const st = await retry("state", () => borrowersRegistry.getState(BigInt(ethers.id(label))));
    if (Number(st.status) !== 2) continue;
    const current: string = await retry("getResolver", () => borrowersRegistry.getResolver(label));
    const dns = encodeDnsName(name);
    // Copy records that differ (from the main resolver, where they were written before).
    const changed: Array<[string, string]> = [];
    for (const k of CREDIT_KEYS) {
      const v = await readDirect(mainResolverAddr, name, k);
      const onCredit = await readDirect(creditResolverAddr, name, k);
      if (v && current.toLowerCase() === mainResolverAddr.toLowerCase() && v !== onCredit) changed.push([k, v]);
    }
    if (changed.length) {
      const calls = changed.map(([k, v]) => iface.encodeFunctionData("setText", [dns, k, v]));
      txs[`copyRecords:${label}`] = await send(`copy ${changed.length} records of ${name}`, () => creditAdmin.multicall(calls));
    }
    if (current.toLowerCase() !== creditResolverAddr.toLowerCase()) {
      await borrowersRegistry.setResolver.staticCall(BigInt(st.tokenId), creditResolverAddr);
      txs[`repoint:${label}`] = await send(`repoint ${name} to credit resolver`, () =>
        borrowersRegistry.setResolver(BigInt(st.tokenId), creditResolverAddr)
      );
    }
    migrated[name] = { from: current, to: creditResolverAddr, copied: changed.map(([k]) => k) };
  }
  console.log("[ko-rema/scope] borrower names", migrated);

  // ---- 6. ko-rema.eth and borrowers.<root> move to the admin only owner resolver ----
  const ethRegistry = new ethers.Contract(manifest.ethRegistry, regAbi, admin);
  for (const [label, registry, name] of [
    ["borrowers", koRemaRegistry, borrowersName],
    [root.split(".")[0], ethRegistry, root],
  ] as const) {
    const cur: string = await retry("getResolver", () => registry.getResolver(label));
    if (cur.toLowerCase() !== ownerResolverAddr.toLowerCase()) {
      const st = await retry("state", () => registry.getState(BigInt(ethers.id(label))));
      await registry.setResolver.staticCall(BigInt(st.tokenId), ownerResolverAddr);
      txs[`repoint:${name}`] = await send(`repoint ${name} to owner resolver`, () => registry.setResolver(BigInt(st.tokenId), ownerResolverAddr));
    }
  }

  // ---- 7. Scoped grants verified to work, THEN the agent's root text role goes ----
  const mainAgent = resolverAs(mainResolverAddr, agent);
  for (const k of OPS_KEYS) {
    if (!(await mainAdmin.hasRoles(keyResource(k), ROLE_SET_TEXT, agent.address))) throw new Error(`missing grant ${k}`);
  }
  await mainAgent.setText.staticCall(encodeDnsName(opsNames[1]), "status", "active");
  const agentMainRoot = BigInt(await retry("roles", () => mainAdmin.roles(0n, agent.address)));
  if (agentMainRoot !== 0n) {
    await mainAdmin.revokeRootRoles.staticCall(agentMainRoot, agent.address);
    txs.revokeMainRoot = await send(`revoke agent root roles (${agentMainRoot}) on main resolver`, () =>
      mainAdmin.revokeRootRoles(agentMainRoot, agent.address)
    );
  } else {
    console.log("[ko-rema/scope] agent already holds no root roles on the main resolver");
  }

  // ---- 8. Proofs: staticCall from the agent key ----
  const ur = new ethers.Contract(config.ensUniversalResolverAddress, ENSV2_UNIVERSAL_RESOLVER_ABI, provider);
  const routed = async (name: string) => String((await retry(`findResolver ${name}`, () => ur.findResolver(encodeDnsName(name))))[0]);
  const creditName = manifest.testBorrower?.name ?? `b2157a3d50.${borrowersName}`;
  const routing: Record<string, string> = {};
  for (const n of [root, ...opsNames, `policy.${root}`, borrowersName, creditName]) routing[n] = await routed(n);
  console.log("[ko-rema/scope] UR routing", routing);
  const expectRoute = (n: string, a: string) => {
    if (routing[n].toLowerCase() !== a.toLowerCase()) throw new Error(`${n} routes to ${routing[n]}, expected ${a}`);
  };
  opsNames.forEach((n) => expectRoute(n, mainResolverAddr));
  [root, `policy.${root}`, borrowersName].forEach((n) => expectRoute(n, ownerResolverAddr));
  expectRoute(creditName, creditResolverAddr);

  const onRouted = (name: string) => resolverAs(routing[name], agent);
  const asAgent = (addr: string) => resolverAs(addr, agent);
  const ok = async (fn: () => Promise<unknown>) => {
    const r = await reverts(fn);
    return { succeeds: !r.reverted, detail: r.reason || "ok" };
  };
  const proofs: Array<{ check: string; expect: "succeeds" | "reverts"; succeeds: boolean; detail: string }> = [];
  const add = async (check: string, expect: "succeeds" | "reverts", fn: () => Promise<unknown>) => {
    const r = await ok(fn);
    proofs.push({ check, expect, ...r });
  };
  await add(`setText(hbarx.${root}, "status") on its resolver (main)`, "succeeds", () =>
    onRouted(opsNames[1]).setText.staticCall(encodeDnsName(opsNames[1]), "status", "active"));
  await add(`multicall setText(agent.${root}, loansUnderwritten + ${ENS_UPDATED_AT_KEY})`, "succeeds", () =>
    onRouted(opsNames[0]).multicall.staticCall([
      iface.encodeFunctionData("setText", [encodeDnsName(opsNames[0]), "loansUnderwritten", "1"]),
      iface.encodeFunctionData("setText", [encodeDnsName(opsNames[0]), ENS_UPDATED_AT_KEY, new Date().toISOString()]),
    ]));
  await add(`setText(${root}, "status") on its resolver (owner)`, "reverts", () =>
    onRouted(root).setText.staticCall(encodeDnsName(root), "status", "paused"));
  await add(`setText(${root}, "url") on the main resolver (key not granted)`, "reverts", () =>
    asAgent(mainResolverAddr).setText.staticCall(encodeDnsName(root), "url", "https://evil.example"));
  await add(`setText(agent.${root}, "description") (admin owned key on its own name)`, "reverts", () =>
    onRouted(opsNames[0]).setText.staticCall(encodeDnsName(opsNames[0]), "description", "x"));
  await add(`setText(policy.${root}, "ko-rema.perLoanCapUsdc") on its resolver`, "reverts", () =>
    onRouted(`policy.${root}`).setText.staticCall(encodeDnsName(`policy.${root}`), "ko-rema.perLoanCapUsdc", "1000000"));
  await add(`setText(${borrowersName}, "${CREDIT_RESOLVER_TEXT_KEY}") on its resolver`, "reverts", () =>
    onRouted(borrowersName).setText.staticCall(encodeDnsName(borrowersName), CREDIT_RESOLVER_TEXT_KEY, agent.address));
  await add(`setText(${creditName}, "ko-rema.lastLoan") on its resolver (credit)`, "succeeds", () =>
    onRouted(creditName).setText.staticCall(encodeDnsName(creditName), "ko-rema.lastLoan", "proof:opened"));
  await add(`setText(${creditName}, "url") on the credit resolver (key not granted)`, "reverts", () =>
    onRouted(creditName).setText.staticCall(encodeDnsName(creditName), "url", "https://evil.example"));
  await add(`setText(${creditName}, "ko-rema.lastLoan") on the main resolver (root role gone)`, "reverts", () =>
    asAgent(mainResolverAddr).setText.staticCall(encodeDnsName(creditName), "ko-rema.lastLoan", "x"));
  await add(`setText(hbarx.${root}, "status") on the credit resolver`, "reverts", () =>
    asAgent(creditResolverAddr).setText.staticCall(encodeDnsName(opsNames[1]), "status", "paused"));
  for (const [label, addr] of [["main", mainResolverAddr], ["credit", creditResolverAddr], ["owner", ownerResolverAddr]] as const) {
    await add(`setAddress(60) on the ${label} resolver`, "reverts", () =>
      asAgent(addr).setAddress.staticCall(encodeDnsName(label === "credit" ? creditName : opsNames[0]), 60, agent.address));
    await add(`grantRootRoles(all) to itself on the ${label} resolver`, "reverts", () =>
      asAgent(addr).grantRootRoles.staticCall(ALL_ROLES, agent.address));
    await add(`grantSetterRoles(setText(*, "url")) to itself on the ${label} resolver`, "reverts", () =>
      asAgent(addr).grantSetterRoles.staticCall(iface.encodeFunctionData("setText", [encodeDnsName(root), "url", ""]), agent.address));
  }
  await add(`repoint ${creditName} (borrowers registry setResolver)`, "reverts", () =>
    new ethers.Contract(borrowersRegistryAddr, regAbi, agent).setResolver.staticCall(BigInt(ethers.id(creditName.split(".")[0])), agent.address));

  let failed = 0;
  for (const p of proofs) {
    const pass = (p.expect === "succeeds") === p.succeeds;
    if (!pass) failed++;
    console.log(`[ko-rema/scope] PROOF ${pass ? "PASS" : "FAIL"} expect ${p.expect.padEnd(8)} ${p.check}${p.succeeds ? "" : `  <- ${p.detail}`}`);
  }

  const roleMap = {
    mainResolverAgentRootRoles: String(await mainAdmin.roles(0n, agent.address)),
    creditResolverAgentRootRoles: String(await creditAdmin.roles(0n, agent.address)),
    ownerResolverAgentRootRoles: String(await ownerAdmin.roles(0n, agent.address)),
    mainResolverAgentKeys: OPS_KEYS,
    creditResolverAgentKeys: CREDIT_KEYS,
  };
  console.log("[ko-rema/scope] role map", roleMap);

  writeManifest({
    creditResolver: creditResolverAddr,
    ownerResolver: ownerResolverAddr,
    scopeTxs: txs,
    scopedRolesProof: {
      checkedAt: new Date().toISOString(),
      mechanism:
        "grantSetterRoles(setText(name,key,\"\"), agent): ROLE_SET_TEXT on resource keccak256(key). Name scope by ENSv2 routing: each name points at the resolver that serves it.",
      agent: agent.address,
      routing,
      roleMap,
      checks: proofs.map((p) => ({ check: p.check, expect: p.expect, result: p.succeeds ? "succeeds" : "reverts", detail: p.succeeds ? "" : p.detail })),
      allPassed: failed === 0,
    },
  });
  console.log("[ko-rema/scope] txs", Object.fromEntries(Object.entries(txs).map(([k, v]) => [k, tx(v)])));
  if (failed) throw new Error(`${failed} proof(s) failed`);
}

main().catch((err) => {
  console.error("[ko-rema/scope-agent-roles] Failed:", err?.shortMessage ?? err);
  process.exit(1);
});
