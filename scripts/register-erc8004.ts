import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import { ENSV2_PERMISSIONED_RESOLVER_ABI, ENSV2_UNIVERSAL_RESOLVER_ABI } from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { encodeDnsName } from "../agent/src/adapters/ensv2.js";
import { retry, send, sepoliaProvider } from "./_ensv2-tx.js";

/**
 * Registers Ko-Rema in the official ERC-8004 IdentityRegistry (erc-8004/erc-8004-contracts) on
 * Hedera testnet (chain 296, HEDERA_PRIVATE_KEY, the key the agent acts with) and on Ethereum
 * Sepolia (ENS admin key, the owner of ko-rema.eth), then links both back from ENS with ENSIP-25:
 *
 *   agent.ko-rema.eth  text  agent-registration[<ERC-7930 registry>][<agentId>] = "1"
 *
 * The agentURI is a base64 data: URI holding the ERC-8004 registration file (allowed by the spec),
 * and lists both registrations once the ids are known. Idempotent: ids are kept in
 * contracts/deployments.erc8004.json and checked with ownerOf before anything is sent.
 *
 * Usage: npm --workspace=agent run register:erc8004
 */
const IDENTITY_REGISTRY = "0x8004A818BFB912233c491871b3d84c89A494BD9e"; // testnets (README)
const OUT = path.resolve(process.cwd(), "../contracts/deployments.erc8004.json");
const APP_URL = "https://korema.vercel.app";
const API_URL = "https://ko-rema-agent.onrender.com";

const IDENTITY_ABI = [
  "function register(string agentURI) returns (uint256 agentId)",
  "function setAgentURI(uint256 agentId, string newURI)",
  "function tokenURI(uint256 tokenId) view returns (string)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "function balanceOf(address owner) view returns (uint256)",
  "event Registered(uint256 indexed agentId, string agentURI, address indexed owner)",
];

/** ERC-7930 interoperable address for an EVM contract: version 1, eip155, minimal big-endian chain id. */
export function erc7930(chainId: number, address: string): string {
  let hex = BigInt(chainId).toString(16);
  if (hex.length % 2) hex = `0${hex}`;
  const chainLen = (hex.length / 2).toString(16).padStart(2, "0");
  return `0x0001` + `0000` + chainLen + hex + `14` + address.toLowerCase().replace(/^0x/, "");
}

interface ChainTarget {
  key: "hederaTestnet" | "sepolia";
  chainId: number;
  explorerTx: (h: string) => string;
  provider: ethers.JsonRpcProvider;
  signer: ethers.Wallet;
}

function registrationFile(registrations: Array<{ agentId: number; agentRegistry: string }>, ensName: string) {
  return {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "Ko-Rema",
    description:
      "AI lending agent on Hedera. Lends USDC against HBARX, HBAR and SAUCE, priced at the real SaucerSwap exit for the exact size, not the oracle. Its limits live on policy.ko-rema.eth, a name its own key cannot change.",
    image: `${APP_URL}/icon.svg`,
    services: [
      { name: "web", endpoint: APP_URL },
      { name: "api", endpoint: `${API_URL}/api/quote` },
      { name: "ENS", endpoint: ensName, version: "v1" },
    ],
    x402Support: false,
    active: true,
    registrations,
    supportedTrust: ["reputation"],
  };
}

const toDataUri = (obj: unknown) =>
  `data:application/json;base64,${Buffer.from(JSON.stringify(obj)).toString("base64")}`;

async function main() {
  const config = loadConfig();
  const adminKey = process.env.ENS_ADMIN_PRIVATE_KEY || "";
  if (!adminKey.startsWith("0x")) throw new Error("Missing ENS_ADMIN_PRIVATE_KEY");
  if (!config.hederaPrivateKey) throw new Error("Missing HEDERA_PRIVATE_KEY");
  const ensName = config.agentEnsName;

  const hNet = ethers.Network.from(296);
  const hReq = new ethers.FetchRequest("https://testnet.hashio.io/api");
  hReq.timeout = 60_000;
  const hederaProvider = new ethers.JsonRpcProvider(hReq, hNet, { staticNetwork: hNet });
  const sepolia = sepoliaProvider(config.ensRpcUrl);
  const admin = new ethers.Wallet(adminKey, sepolia);

  const targets: ChainTarget[] = [
    {
      key: "hederaTestnet",
      chainId: 296,
      explorerTx: (h) => `https://hashscan.io/testnet/transaction/${h}`,
      provider: hederaProvider,
      signer: new ethers.Wallet(config.hederaPrivateKey, hederaProvider),
    },
    {
      key: "sepolia",
      chainId: 11155111,
      explorerTx: (h) => `https://sepolia.etherscan.io/tx/${h}`,
      provider: sepolia,
      signer: admin,
    },
  ];

  const saved: Record<string, any> = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, "utf8")) : {};

  // ---- 1. Register on each chain (skip if we already hold the id) ----
  for (const t of targets) {
    const code = await retry(`${t.key} getCode`, () => t.provider.getCode(IDENTITY_REGISTRY));
    if (code === "0x") throw new Error(`No ERC-8004 IdentityRegistry on ${t.key}`);
    const reg = new ethers.Contract(IDENTITY_REGISTRY, IDENTITY_ABI, t.signer);
    const prev = saved[t.key];
    if (prev?.agentId !== undefined) {
      const owner: string = await retry("ownerOf", () => reg.ownerOf(BigInt(prev.agentId)));
      if (owner.toLowerCase() === t.signer.address.toLowerCase()) {
        console.log(`[ko-rema/8004] ${t.key}: already registered as agentId ${prev.agentId}`);
        continue;
      }
    }
    const uri = toDataUri(registrationFile([], ensName));
    const tx = await retry(`${t.key} register`, () => reg["register(string)"](uri));
    console.log(`[ko-rema/8004] ${t.key}: register broadcast ${tx.hash}`);
    const rc = await retry(`${t.key} wait`, () => tx.wait());
    if (!rc || rc.status !== 1) throw new Error(`register reverted on ${t.key}`);
    const ev = rc.logs
      .map((l: ethers.Log) => {
        try {
          return reg.interface.parseLog(l);
        } catch {
          return null;
        }
      })
      .find((p: ethers.LogDescription | null) => p?.name === "Registered");
    if (!ev) throw new Error(`No Registered event on ${t.key}`);
    const agentId = Number(ev.args.agentId);
    saved[t.key] = {
      chainId: t.chainId,
      identityRegistry: IDENTITY_REGISTRY,
      owner: t.signer.address,
      agentId,
      registerTx: rc.hash,
      registerTxUrl: t.explorerTx(rc.hash),
    };
    fs.writeFileSync(OUT, JSON.stringify(saved, null, 2));
    console.log(`[ko-rema/8004] ${t.key}: agentId ${agentId} (${t.explorerTx(rc.hash)})`);
  }

  // ---- 2. Point every agentURI at the full file that lists both registrations ----
  const registrations = targets.map((t) => ({
    agentId: Number(saved[t.key].agentId),
    agentRegistry: `eip155:${t.chainId}:${IDENTITY_REGISTRY}`,
  }));
  const fullUri = toDataUri(registrationFile(registrations, ensName));
  for (const t of targets) {
    const reg = new ethers.Contract(IDENTITY_REGISTRY, IDENTITY_ABI, t.signer);
    const agentId = BigInt(saved[t.key].agentId);
    const cur: string = await retry("tokenURI", () => reg.tokenURI(agentId));
    if (cur !== fullUri) {
      const h = await send(`${t.key} setAgentURI`, () => reg.setAgentURI(agentId, fullUri));
      saved[t.key].setAgentUriTx = h;
      saved[t.key].setAgentUriTxUrl = t.explorerTx(h);
    } else {
      console.log(`[ko-rema/8004] ${t.key}: agentURI already current`);
    }
    const json = JSON.parse(Buffer.from((await reg.tokenURI(agentId)).split(",")[1], "base64").toString());
    console.log(`[ko-rema/8004] ${t.key}: tokenURI name=${json.name} registrations=${JSON.stringify(json.registrations)}`);
  }

  // ---- 3. ENSIP-25 records on agent.ko-rema.eth (admin key, main PermissionedResolver) ----
  const ur = new ethers.Contract(config.ensUniversalResolverAddress, ENSV2_UNIVERSAL_RESOLVER_ABI, sepolia);
  const dns = encodeDnsName(ensName);
  const node = ethers.namehash(ensName);
  const [resolverAddr] = await retry("findResolver", () => ur.findResolver(dns));
  const resolver = new ethers.Contract(resolverAddr, ENSV2_PERMISSIONED_RESOLVER_ABI, admin);
  const textIface = new ethers.Interface(["function text(bytes32 node, string key) view returns (string)"]);
  const readText = async (key: string) => {
    const [raw] = await retry(`UR ${key}`, () => ur.resolve(dns, textIface.encodeFunctionData("text", [node, key])));
    return raw && raw !== "0x" ? String(textIface.decodeFunctionResult("text", raw)[0]) : "";
  };

  const entries: Array<[string, string]> = [];
  for (const t of targets) {
    const key = `agent-registration[${erc7930(t.chainId, IDENTITY_REGISTRY)}][${saved[t.key].agentId}]`;
    saved[t.key].ensip25Key = key;
    entries.push([key, "1"]);
  }
  const changed: Array<[string, string]> = [];
  for (const [k, v] of entries) if ((await readText(k)) !== v) changed.push([k, v]);
  if (changed.length) {
    const calls = changed.map(([k, v]) => resolver.interface.encodeFunctionData("setText", [dns, k, v]));
    const h = await send(`set ${changed.length} ENSIP-25 records`, () => resolver.multicall(calls));
    saved.ensip25Tx = h;
    saved.ensip25TxUrl = `https://sepolia.etherscan.io/tx/${h}`;
  }
  for (const [k] of entries) {
    const v = await readText(k);
    console.log(`[ko-rema/8004] UR.resolve(${ensName}, text("${k}")) = "${v}"`);
    if (v !== "1") throw new Error(`ENSIP-25 record ${k} did not resolve`);
  }

  saved.ensName = ensName;
  saved.updatedAt = new Date().toISOString();
  fs.writeFileSync(OUT, JSON.stringify(saved, null, 2));
  console.log(`[ko-rema/8004] saved ${OUT}`);
}

main().catch((err) => {
  console.error("[ko-rema/register-erc8004] Failed:", err?.shortMessage ?? err);
  process.exit(1);
});
