import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import * as dotenv from "dotenv";

dotenv.config({ path: path.resolve(process.cwd(), "../.env") });
dotenv.config({ path: path.resolve(process.cwd(), ".env") });

/**
 * Registers ko-rema.eth on ENSv2 MAINNET (admin key, idempotent) and gives agent.ko-rema.eth the
 * agent's identity there: addr (ETH + Hedera testnet ENSIP-11), ENSIP-26 agent-context and
 * endpoints, ENSIP-25 links to the ERC-8004 registrations, and the HCS proof topic.
 * The live, frequently changing records (market risk, rulebook, credit names) stay on the
 * Sepolia deployment; ko-rema.eth on mainnet points to them with a ko-rema.liveRecords record.
 *
 * Needs on the admin address, Ethereum mainnet: ~8.1 USDC (one year of rent) and ~0.002 ETH gas.
 * Usage: MAINNET_RPC_URL=... npm --workspace=agent run register:ensv2-mainnet
 */
const LABEL = "ko-rema";
const DURATION = 365n * 24n * 60n * 60n;
const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;

// Official ENSv2 mainnet deployment (ensjs packages/ensjs/src/clients/chain.ts).
const M = {
  ethRegistry: "0xf60aba43E1f7F3DAB1186Ff03B561401C9Df85E2",
  ethRegistrar: "0xD6D8369e55c94Ae8AFA714E6cF7AB5bE54D5CC81",
  verifiableFactory: "0x77510ba162dfeA3d8989E3f0928a691B345730D2",
  permissionedResolverImpl: "0x565b0F456a04Ac9b48758190e90030623Cff57C5",
  userRegistryImpl: "0x3269b830b61b3186Dc6d2f57Cab118E2FBC3E2df",
  universalResolver: "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe",
  usdc: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48",
};

const REGISTRY_ABI = [
  "function getSubregistry(string label) view returns (address)",
  "function getResolver(string label) view returns (address)",
  "function getParent() view returns (address parent, string label)",
  "function getState(uint256 anyId) view returns ((uint8 status, uint64 expiry, address latestOwner, uint256 tokenId, uint256 resource) state)",
  "function setParent(address parent, string label)",
  "function register(string label, address owner, address registry, address resolver, uint256 roleBitmap, uint64 expiry) returns (uint256)",
];
const REGISTRAR_ABI = [
  "function isAvailable(string label) view returns (bool)",
  "function getRegisterPrice(string label, uint64 duration, address paymentToken) view returns (uint256 base, uint256 premium)",
  "function makeCommitment(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, bytes32 referrer) pure returns (bytes32)",
  "function commitmentAt(bytes32 commitment) view returns (uint64)",
  "function commit(bytes32 commitment)",
  "function register(string label, address owner, bytes32 secret, address subregistry, address resolver, uint64 duration, address paymentToken, bytes32 referrer) returns (uint256 tokenId)",
  "function MIN_COMMITMENT_AGE() view returns (uint64)",
];
const ERC20_ABI = [
  "function balanceOf(address) view returns (uint256)",
  "function allowance(address owner, address spender) view returns (uint256)",
  "function approve(address spender, uint256 value) returns (bool)",
];
const FACTORY_ABI = [
  "function deployProxy(address implementation, uint256 salt, bytes data) returns (address)",
  "function predictProxyAddress(address deployer, uint256 salt) view returns (address)",
];
const RESOLVER_ABI = [
  "function initialize((address account, uint256 roleBitmap)[] grants, bytes[] calls)",
  "function setText(bytes name, string key, string value)",
  "function setAddress(bytes name, uint256 coinType, bytes addressBytes)",
  "function multicall(bytes[] calls) returns (bytes[] results)",
];
const EAC_INIT_ABI = ["function initialize((address account, uint256 roleBitmap)[] grants)"];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dnsEncode = (n: string) => ethers.dnsEncode(n) as `0x${string}`;

async function send(label: string, fn: () => Promise<ethers.ContractTransactionResponse>): Promise<string> {
  const tx = await fn();
  console.log(`[ko-rema/ens-mainnet] ${label}: ${tx.hash}`);
  const rc = await tx.wait();
  if (!rc || rc.status !== 1) throw new Error(`${label} reverted: ${tx.hash}`);
  return rc.hash;
}

async function main() {
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  if (!adminKey) throw new Error("Set ENS_ADMIN_PRIVATE_KEY in .env");
  const rpc = process.env.MAINNET_RPC_URL || "https://ethereum-rpc.publicnode.com";
  const provider = new ethers.JsonRpcProvider(rpc, 1, { staticNetwork: true });
  const admin = new ethers.Wallet(adminKey, provider);
  const agentEvm = new ethers.Wallet(process.env.HEDERA_PRIVATE_KEY || "").address;
  const txs: Record<string, string> = {};

  const usdc = new ethers.Contract(M.usdc, ERC20_ABI, admin);
  const registrar = new ethers.Contract(M.ethRegistrar, REGISTRAR_ABI, admin);
  const [base, premium] = await registrar.getRegisterPrice(LABEL, DURATION, M.usdc);
  const price = BigInt(base) + BigInt(premium);
  const ethBal = await provider.getBalance(admin.address);
  const usdcBal = BigInt(await usdc.balanceOf(admin.address));
  console.log(`[ko-rema/ens-mainnet] admin ${admin.address}: ${ethers.formatEther(ethBal)} ETH, ${ethers.formatUnits(usdcBal, 6)} USDC; rent ${ethers.formatUnits(price, 6)} USDC`);
  if (process.argv.includes("--check")) return;

  const factory = new ethers.Contract(M.verifiableFactory, FACTORY_ABI, admin);

  // 1. PermissionedResolver (admin holds all roles).
  const rSalt = BigInt(ethers.id(`ko-rema-mainnet-resolver-${admin.address}`));
  const resolverAddr: string = await factory.predictProxyAddress(admin.address, rSalt);
  if ((await provider.getCode(resolverAddr)) === "0x") {
    const init = new ethers.Interface(RESOLVER_ABI).encodeFunctionData("initialize", [[{ account: admin.address, roleBitmap: ALL_ROLES }], []]);
    txs.deployResolver = await send("deploy resolver", () => factory.deployProxy(M.permissionedResolverImpl, rSalt, init));
  }
  const resolver = new ethers.Contract(resolverAddr, RESOLVER_ABI, admin);

  // 2. UserRegistry for the ko-rema.eth subtree.
  const uSalt = BigInt(ethers.id(`ko-rema-mainnet-user-registry-${admin.address}`));
  const userRegistryAddr: string = await factory.predictProxyAddress(admin.address, uSalt);
  if ((await provider.getCode(userRegistryAddr)) === "0x") {
    const init = new ethers.Interface(EAC_INIT_ABI).encodeFunctionData("initialize", [[{ account: admin.address, roleBitmap: ALL_ROLES }]]);
    txs.deployUserRegistry = await send("deploy UserRegistry", () => factory.deployProxy(M.userRegistryImpl, uSalt, init));
  }
  const userRegistry = new ethers.Contract(userRegistryAddr, REGISTRY_ABI, admin);
  const ethRegistry = new ethers.Contract(M.ethRegistry, REGISTRY_ABI, admin);

  // 3. Register ko-rema.eth (commit, wait, pay USDC, register).
  if ((await ethRegistry.getSubregistry(LABEL)) === ethers.ZeroAddress) {
    if (!(await registrar.isAvailable(LABEL))) throw new Error("ko-rema.eth is not available on mainnet");
    if (usdcBal < price) throw new Error(`Need ${ethers.formatUnits(price, 6)} USDC on ${admin.address}`);
    const secret = ethers.keccak256(await admin.signMessage(`ko-rema ENSv2 mainnet commit secret for ${LABEL}.eth`));
    const commitment: string = await registrar.makeCommitment(LABEL, admin.address, secret, userRegistryAddr, resolverAddr, DURATION, ethers.ZeroHash);
    let at = BigInt(await registrar.commitmentAt(commitment));
    if (at === 0n) {
      txs.commit = await send("commit", () => registrar.commit(commitment));
      at = BigInt(await registrar.commitmentAt(commitment));
    }
    if (BigInt(await usdc.allowance(admin.address, M.ethRegistrar)) < price) {
      txs.approveUsdc = await send("approve USDC", () => usdc.approve(M.ethRegistrar, price));
    }
    const minAge = BigInt(await registrar.MIN_COMMITMENT_AGE());
    for (;;) {
      const t = BigInt((await provider.getBlock("latest"))!.timestamp);
      if (t > at + minAge) break;
      await sleep((Number(at + minAge - t) + 3) * 1000);
    }
    await registrar.register.staticCall(LABEL, admin.address, secret, userRegistryAddr, resolverAddr, DURATION, M.usdc, ethers.ZeroHash);
    txs.register = await send("register ko-rema.eth", () =>
      registrar.register(LABEL, admin.address, secret, userRegistryAddr, resolverAddr, DURATION, M.usdc, ethers.ZeroHash)
    );
  }
  const [parent] = await userRegistry.getParent();
  if (parent.toLowerCase() !== M.ethRegistry.toLowerCase()) {
    txs.setParent = await send("setParent", () => userRegistry.setParent(M.ethRegistry, LABEL));
  }

  // 4. agent.ko-rema.eth
  if ((await userRegistry.getResolver("agent")).toLowerCase() !== resolverAddr.toLowerCase()) {
    const expiry = BigInt((await ethRegistry.getState(BigInt(ethers.id(LABEL)))).expiry);
    txs.registerAgent = await send("register agent.ko-rema.eth", () =>
      userRegistry.register("agent", admin.address, ethers.ZeroAddress, resolverAddr, 0n, expiry)
    );
  }

  // 5. Records.
  const erc8004 = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "../contracts/deployments.erc8004.json"), "utf8"));
  const ensip25Keys: string[] = [];
  const walk = (o: unknown) => {
    if (o && typeof o === "object") for (const [k, v] of Object.entries(o)) {
      if (typeof v === "string" && v.startsWith("agent-registration[")) ensip25Keys.push(v);
      else if (k === "ensip25Key" && typeof v === "string") ensip25Keys.push(v);
      else walk(v);
    }
  };
  walk(erc8004);
  const agent = dnsEncode(`agent.${LABEL}.eth`);
  const root = dnsEncode(`${LABEL}.eth`);
  const api = "https://ko-rema-agent.onrender.com";
  const texts: Array<[string, string, string]> = [
    [agent, "agent-endpoint[web]", "https://korema.vercel.app"],
    [agent, "agent-endpoint[api]", api],
    [agent, "agent-endpoint[x402]", `${api}/x402`],
    [agent, "agent-context", "# Ko-Rema lending agent\n\nLends USDC on Hedera against HBARX, HBAR and SAUCE at what the collateral would really sell for, and checks whether a price is real before trusting it. Ask it: POST " + api + "/api/quote {\"marketKey\":\"sauce\",\"collateralAmount\":50000,\"requestedUsdc\":100}. Live records: agent.ko-rema.eth on ENSv2 Sepolia."],
    [agent, "ko-rema.proof", "https://hashscan.io/testnet/topic/0.0.11742470"],
    [agent, "description", "AI lending agent on Hedera that lends against the real exit, not the oracle price."],
    [root, "url", "https://korema.vercel.app"],
    [root, "description", "Ko-Rema: an AI lending agent on Hedera that treats every price as a claim."],
    [root, "ko-rema.liveRecords", "Market risk (hbarx, hbar, sauce), the rulebook (policy) and borrower credit names (borrowers) are live on ENSv2 Sepolia under ko-rema.eth."],
    ...ensip25Keys.map((k) => [agent, k, "1"] as [string, string, string]),
  ];
  const iface = new ethers.Interface(RESOLVER_ABI);
  const calls = [
    iface.encodeFunctionData("setAddress", [agent, 60n, agentEvm]),
    iface.encodeFunctionData("setAddress", [agent, 0x80000000n | 296n, agentEvm]),
    ...texts.map(([n, k, v]) => iface.encodeFunctionData("setText", [n, k, v])),
  ];
  txs.records = await send(`set ${calls.length} records`, () => resolver.multicall(calls));

  // 6. Verify by name.
  const ur = new ethers.Contract(M.universalResolver, ["function resolve(bytes,bytes) view returns (bytes,address)"], provider);
  const ti = new ethers.Interface(["function text(bytes32,string) view returns (string)"]);
  const [raw] = await ur.resolve(agent, ti.encodeFunctionData("text", [ethers.namehash(`agent.${LABEL}.eth`), "agent-endpoint[api]"]));
  console.log(`[ko-rema/ens-mainnet] UR mainnet agent-endpoint[api] = ${ti.decodeFunctionResult("text", raw)[0]}`);

  const outPath = path.resolve(process.cwd(), "../contracts/deployments.ensv2Mainnet.json");
  fs.writeFileSync(outPath, JSON.stringify({ network: "mainnet", contracts: M, admin: admin.address, resolver: resolverAddr, userRegistry: userRegistryAddr, names: [`${LABEL}.eth`, `agent.${LABEL}.eth`], ensip25Keys, txs, at: new Date().toISOString() }, null, 2));
  console.log(`[ko-rema/ens-mainnet] done`, txs);
}

main().catch((err) => {
  console.error("[ko-rema/ens-mainnet] Failed:", err?.shortMessage ?? err?.message ?? err);
  process.exit(1);
});
