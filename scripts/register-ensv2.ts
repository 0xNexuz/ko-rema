import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import {
  ENSV2_SEPOLIA_CONTRACTS,
  ENSV2_UNIVERSAL_RESOLVER_ABI,
  ENSV2_VERIFIABLE_FACTORY_ABI,
} from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { encodeDnsName } from "../agent/src/adapters/ensv2.js";

/**
 * Registers ko-rema.eth on the live ENSv2 Sepolia deployment and builds its subtree:
 *
 *   1. Deploys a UserRegistry proxy for ko-rema.eth through the canonical VerifiableFactory
 *      (the ensjs `deploySubregistry` pattern), admin = ENS_ADMIN wallet.
 *   2. Registers ko-rema.eth through the ENSv2 ETHRegistrar (commit, wait, register),
 *      paying the rent in the testnet MockUSDC the registrar accepts. The name is owned by the
 *      admin wallet, its subregistry is the UserRegistry above, its resolver is the
 *      PermissionedResolver deployed by setup-ensv2.ts.
 *   3. Links the UserRegistry back to its parent (setParent(ETHRegistry, "ko-rema")) so the
 *      subtree has a canonical name.
 *   4. Registers agent / hbarx / hbar / sauce in the UserRegistry, each pointing at the same
 *      PermissionedResolver.
 *   5. Verifies everything through the UniversalResolver by name.
 *
 * Idempotent: every step checks chain state first and is skipped when already done.
 * Usage: npm --workspace=agent run register:ensv2
 */

// Live ENSv2 Sepolia contracts (ensdomains/ensjs packages/ensjs/src/clients/chain.ts).
// The UniversalResolver's ROOT_REGISTRY().getSubregistry("eth") is ETH_REGISTRY below.
const ETH_REGISTRY = "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4";
const ETH_REGISTRAR = "0xf633e7FC17e2bbE0D0965D18ec1821dcB754a3d3";
const USER_REGISTRY_IMPL = "0x0822d199699f0a9D378617817a1439663234a126";
const MOCK_USDC = "0x240b0316Df57887DBBE58b586508b19e633a14aa";

const LABEL = "ko-rema";
const SUBLABELS = ["agent", "hbarx", "hbar", "sauce"] as const;
const DURATION = 365n * 24n * 60n * 60n; // 1 year

// EnhancedAccessControl: every regular role + every admin role.
const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
// RegistryRolesLib token roles handed to each subname owner.
const ROLE_UNREGISTER = 1n << 12n;
const ROLE_RENEW = 1n << 16n;
const ROLE_SET_SUBREGISTRY = 1n << 20n;
const ROLE_SET_RESOLVER = 1n << 24n;
const SUBNAME_ROLES = ROLE_UNREGISTER | ROLE_RENEW | ROLE_SET_SUBREGISTRY | ROLE_SET_RESOLVER;

const REGISTRY_ABI = [
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function getParent() view returns (address parent, string label)",
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource) state)",
  "function setParent(address parent, string label)",
  "function setResolver(uint256 anyId, address resolver)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
] as const;

const REGISTRAR_ABI = [
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
  "function commitmentAt(bytes32 commitment) view returns (uint64)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256 tokenId)",
  "function MIN_COMMITMENT_AGE() view returns (uint64)",
  "function MAX_COMMITMENT_AGE() view returns (uint64)",
] as const;

const MOCK_ERC20_ABI = [
  "function mint(address to, uint256 amount)",
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
] as const;

const EAC_INIT_ABI = ["function initialize((address account, uint256 roleBitmap)[] grants)"] as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function retry<T>(label: string, fn: () => Promise<T>, attempts = 4): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = (err as { shortMessage?: string; message?: string }).shortMessage ?? String(err);
      if (/revert|CALL_EXCEPTION/i.test(msg)) throw err; // a revert will not fix itself
      console.warn(`[ko-rema/ens-register] ${label} failed (${msg}), retry ${i + 1}/${attempts}`);
      await sleep(4000 * (i + 1));
    }
  }
  throw lastErr;
}

async function send(label: string, txPromise: () => Promise<ethers.ContractTransactionResponse>) {
  const tx = await retry(label, txPromise);
  console.log(`[ko-rema/ens-register] ${label}: broadcast ${tx.hash}`);
  const rc = await retry(`${label} wait`, () => tx.wait());
  if (!rc || rc.status !== 1) throw new Error(`${label} reverted: ${tx.hash}`);
  return rc.hash;
}

async function main() {
  const config = loadConfig();
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  if (!adminKey.startsWith("0x") || adminKey.length !== 66) {
    throw new Error("Missing ENS_ADMIN_PRIVATE_KEY in .env.");
  }
  if (config.ensNetwork === "mainnet") {
    throw new Error("register-ensv2 targets the ENSv2 Sepolia deployment only.");
  }

  const net = ethers.Network.from(11155111);
  const req = new ethers.FetchRequest(config.ensRpcUrl);
  req.timeout = 60_000;
  const provider = new ethers.JsonRpcProvider(req, net, { staticNetwork: net });
  const admin = new ethers.Wallet(adminKey, provider);

  const rootName = config.ensRootDomain || `${LABEL}.eth`;
  if (rootName !== `${LABEL}.eth`) throw new Error(`ENS_ROOT_DOMAIN must be ${LABEL}.eth`);

  const manifestPath = path.resolve(process.cwd(), "../contracts/deployments.ensv2Sepolia.json");
  const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, "utf8")) : {};
  const resolverAddr: string =
    config.ensPermissionedResolverAddress || manifest.permissionedResolverProxy || "";
  if (!ethers.isAddress(resolverAddr) || (await provider.getCode(resolverAddr)) === "0x") {
    throw new Error("PermissionedResolver not found. Run setup:ensv2 first.");
  }

  const txs: Record<string, string> = {};
  const ethRegistry = new ethers.Contract(ETH_REGISTRY, REGISTRY_ABI, admin);
  const registrar = new ethers.Contract(ETH_REGISTRAR, REGISTRAR_ABI, admin);
  const factory = new ethers.Contract(
    ENSV2_SEPOLIA_CONTRACTS.verifiableFactory,
    ENSV2_VERIFIABLE_FACTORY_ABI,
    admin
  );

  console.log(`[ko-rema/ens-register] admin=${admin.address} resolver=${resolverAddr}`);
  console.log(
    `[ko-rema/ens-register] admin balance ${ethers.formatEther(await provider.getBalance(admin.address))} ETH`
  );

  // ---- 1. UserRegistry for ko-rema.eth (deterministic VerifiableFactory proxy) ----
  const salt = BigInt(ethers.id(`ko-rema-ensv2-user-registry-${admin.address}`));
  const userRegistryAddr: string = await factory.predictProxyAddress(admin.address, salt);
  if ((await provider.getCode(userRegistryAddr)) === "0x") {
    const initData = new ethers.Interface(EAC_INIT_ABI).encodeFunctionData("initialize", [
      [{ account: admin.address, roleBitmap: ALL_ROLES }],
    ]);
    txs.deployUserRegistry = await send("deploy UserRegistry", () =>
      factory.deployProxy(USER_REGISTRY_IMPL, salt, initData)
    );
  } else {
    console.log(`[ko-rema/ens-register] UserRegistry already deployed at ${userRegistryAddr}`);
  }
  const verifiedImpl: string = await factory.verifyContract(userRegistryAddr);
  console.log(`[ko-rema/ens-register] UserRegistry ${userRegistryAddr} impl=${verifiedImpl}`);
  const userRegistry = new ethers.Contract(userRegistryAddr, REGISTRY_ABI, admin);

  // ---- 2. Register ko-rema.eth through the ENSv2 ETHRegistrar ----
  const currentSub: string = await ethRegistry.getSubregistry(LABEL);
  const currentRes: string = await ethRegistry.getResolver(LABEL);
  if (currentSub === ethers.ZeroAddress && (await registrar.isAvailable(LABEL))) {
    // Deterministic but private secret: derived from an admin signature, so a rerun after a
    // crash reuses the same commitment instead of paying for a new one.
    const secret = ethers.keccak256(
      await admin.signMessage(`ko-rema ENSv2 commit secret for ${LABEL}.eth`)
    );
    const referrer = ethers.ZeroHash;
    const commitment: string = await registrar.makeCommitment(
      LABEL,
      admin.address,
      secret,
      userRegistryAddr,
      resolverAddr,
      DURATION,
      referrer
    );
    const minAge = BigInt(await registrar.MIN_COMMITMENT_AGE());
    const maxAge = BigInt(await registrar.MAX_COMMITMENT_AGE());
    let committedAt = BigInt(await registrar.commitmentAt(commitment));
    const now = BigInt((await provider.getBlock("latest"))!.timestamp);
    if (committedAt === 0n || now - committedAt >= maxAge) {
      txs.commit = await send("commit", () => registrar.commit(commitment));
      committedAt = BigInt(await registrar.commitmentAt(commitment));
    } else {
      console.log(`[ko-rema/ens-register] reusing commitment made at ${committedAt}`);
    }

    // Pay in the registrar's testnet MockUSDC (public mint).
    const [base, premium] = await registrar.getRegisterPrice(LABEL, DURATION, MOCK_USDC);
    const price = BigInt(base) + BigInt(premium);
    console.log(`[ko-rema/ens-register] price ${ethers.formatUnits(price, 6)} USDC`);
    const usdc = new ethers.Contract(MOCK_USDC, MOCK_ERC20_ABI, admin);
    if (BigInt(await usdc.balanceOf(admin.address)) < price) {
      txs.mintUsdc = await send("mint MockUSDC", () => usdc.mint(admin.address, price * 2n));
    }
    if (BigInt(await usdc.allowance(admin.address, ETH_REGISTRAR)) < price) {
      txs.approveUsdc = await send("approve MockUSDC", () => usdc.approve(ETH_REGISTRAR, price * 2n));
    }

    // Wait out MIN_COMMITMENT_AGE on chain time.
    for (;;) {
      const t = BigInt((await provider.getBlock("latest"))!.timestamp);
      if (t > committedAt + minAge) break;
      const waitS = Number(committedAt + minAge - t) + 3;
      console.log(`[ko-rema/ens-register] waiting ${waitS}s for commitment to mature...`);
      await sleep(waitS * 1000);
    }

    await registrar.register.staticCall(
      LABEL, admin.address, secret, userRegistryAddr, resolverAddr, DURATION, MOCK_USDC, referrer
    );
    txs.registerName = await send("register ko-rema.eth", () =>
      registrar.register(
        LABEL, admin.address, secret, userRegistryAddr, resolverAddr, DURATION, MOCK_USDC, referrer
      )
    );
  } else if (currentSub === ethers.ZeroAddress) {
    throw new Error(`${LABEL}.eth is not available and has no subregistry; it is owned elsewhere.`);
  } else {
    console.log(`[ko-rema/ens-register] ${LABEL}.eth already registered (subregistry=${currentSub}, resolver=${currentRes})`);
    if (currentSub.toLowerCase() !== userRegistryAddr.toLowerCase()) {
      throw new Error(`Unexpected subregistry ${currentSub} for ${LABEL}.eth`);
    }
    // scope:agent-roles moves ko-rema.eth to the admin only owner resolver; keep it there.
    const rootResolverAddr: string = manifest.ownerResolver || resolverAddr;
    if (currentRes.toLowerCase() !== rootResolverAddr.toLowerCase()) {
      const tokenId = BigInt(ethers.id(LABEL));
      txs.setRootResolver = await send("set ko-rema.eth resolver", () =>
        ethRegistry.setResolver(tokenId, rootResolverAddr)
      );
    }
  }

  // ---- 3. Canonical parent link ----
  const [parent, parentLabel] = await userRegistry.getParent();
  if (parent.toLowerCase() !== ETH_REGISTRY.toLowerCase() || parentLabel !== LABEL) {
    txs.setParent = await send("setParent", () => userRegistry.setParent(ETH_REGISTRY, LABEL));
  }

  // ---- 4. Subnames in the ko-rema.eth subtree ----
  const parentState = await ethRegistry.getState(BigInt(ethers.id(LABEL)));
  const parentExpiry = BigInt(parentState.expiry);
  for (const sub of SUBLABELS) {
    const existingRes: string = await userRegistry.getResolver(sub);
    if (existingRes.toLowerCase() === resolverAddr.toLowerCase()) {
      console.log(`[ko-rema/ens-register] ${sub}.${rootName} already registered`);
      continue;
    }
    const state = await userRegistry.getState(BigInt(ethers.id(sub)));
    if (Number(state.status) !== 0) {
      // Registered but pointing elsewhere: repoint to the PermissionedResolver.
      txs[`setResolver:${sub}`] = await send(`setResolver ${sub}`, () =>
        userRegistry.setResolver(BigInt(state.tokenId), resolverAddr)
      );
      continue;
    }
    await userRegistry.register.staticCall(
      sub, admin.address, ethers.ZeroAddress, resolverAddr, SUBNAME_ROLES, parentExpiry
    );
    txs[`register:${sub}`] = await send(`register ${sub}.${rootName}`, () =>
      userRegistry.register(sub, admin.address, ethers.ZeroAddress, resolverAddr, SUBNAME_ROLES, parentExpiry)
    );
  }

  // ---- 5. Verify through the UniversalResolver, by name only ----
  const ur = new ethers.Contract(
    config.ensUniversalResolverAddress || ENSV2_SEPOLIA_CONTRACTS.universalResolver,
    ENSV2_UNIVERSAL_RESOLVER_ABI,
    provider
  );
  const textIface = new ethers.Interface(["function text(bytes32 node, string key) view returns (string)"]);
  const names = [rootName, ...SUBLABELS.map((s) => `${s}.${rootName}`)];
  const checks: Record<string, unknown> = {};
  for (const name of names) {
    const [found] = await ur.findResolver(encodeDnsName(name));
    checks[name] = { findResolver: found };
    console.log(`[ko-rema/ens-register] UR.findResolver(${name}) = ${found}`);
    if (found.toLowerCase() !== resolverAddr.toLowerCase()) {
      throw new Error(`UniversalResolver does not route ${name} to ${resolverAddr}`);
    }
  }
  const probes: Array<[string, string]> = [
    [`agent.${rootName}`, "strategyModel"],
    [`agent.${rootName}`, "hederaAccount"],
    [`sauce.${rootName}`, "status"],
    [`hbarx.${rootName}`, "loanbook"],
    [`hbar.${rootName}`, "maxLTV"],
  ];
  for (const [name, key] of probes) {
    const call = textIface.encodeFunctionData("text", [ethers.namehash(name), key]);
    const [raw, via] = await ur.resolve(encodeDnsName(name), call);
    const [value] = textIface.decodeFunctionResult("text", raw);
    console.log(`[ko-rema/ens-register] UR.resolve(${name}, text("${key}")) = "${value}" via ${via}`);
    (checks[name] as Record<string, unknown>)[key] = value;
  }

  const out = {
    ...manifest,
    ethRegistry: ETH_REGISTRY,
    ethRegistrar: ETH_REGISTRAR,
    userRegistryImpl: USER_REGISTRY_IMPL,
    koRemaUserRegistry: userRegistryAddr,
    rootName,
    subnames: names.slice(1),
    registrationTxs: { ...(manifest.registrationTxs ?? {}), ...txs },
    universalResolverChecks: checks,
    registeredAt: manifest.registeredAt ?? new Date().toISOString(),
  };
  fs.writeFileSync(manifestPath, JSON.stringify(out, null, 2));
  console.log(`[ko-rema/ens-register] tx hashes:`, txs);
  console.log(`[ko-rema/ens-register] Saved manifest to ${manifestPath}`);
}

main().catch((err) => {
  console.error("[ko-rema/register-ensv2] Failed:", err?.shortMessage ?? err);
  process.exit(1);
});
