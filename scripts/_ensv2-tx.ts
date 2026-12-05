import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";

/** Small shared helpers for the ENSv2 setup scripts (retry flaky RPC, send and wait, manifest). */

export const ETH_REGISTRY = "0xD4eBcbBdF463C9c45784603Db0dDD499BC44A8B4";
export const USER_REGISTRY_IMPL = "0x0822d199699f0a9D378617817a1439663234a126";
// EnhancedAccessControl: every regular role + every admin role.
export const ALL_ROLES = 0x1111111111111111111111111111111111111111111111111111111111111111n;
// RegistryRolesLib token roles handed to admin owned subnames.
export const ROLE_UNREGISTER = 1n << 12n;
export const ROLE_RENEW = 1n << 16n;
export const ROLE_SET_SUBREGISTRY = 1n << 20n;
export const ROLE_SET_RESOLVER = 1n << 24n;
export const SUBNAME_ROLES = ROLE_UNREGISTER | ROLE_RENEW | ROLE_SET_SUBREGISTRY | ROLE_SET_RESOLVER;

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function retry<T>(label: string, fn: () => Promise<T>, attempts = 5): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = (err as { shortMessage?: string; message?: string }).shortMessage ?? String(err);
      if (/revert|CALL_EXCEPTION|insufficient funds/i.test(msg)) throw err;
      console.warn(`[ko-rema] ${label} failed (${msg.slice(0, 160)}), retry ${i + 1}/${attempts}`);
      await sleep(3000 * (i + 1));
    }
  }
  throw lastErr;
}

export async function send(
  label: string,
  txPromise: () => Promise<ethers.ContractTransactionResponse | ethers.TransactionResponse>
): Promise<string> {
  const tx = await retry(label, txPromise);
  console.log(`[ko-rema] ${label}: broadcast ${tx.hash}`);
  const rc = await retry(`${label} wait`, () => tx.wait());
  if (!rc || rc.status !== 1) throw new Error(`${label} reverted: ${tx.hash}`);
  return rc.hash;
}

/** True when the call reverts (used to prove a key has no permission). */
export async function reverts(fn: () => Promise<unknown>): Promise<{ reverted: boolean; reason: string }> {
  try {
    await fn();
    return { reverted: false, reason: "" };
  } catch (err) {
    const e = err as { shortMessage?: string; revert?: { name?: string; args?: unknown[] }; message?: string };
    const reason = e.revert?.name
      ? `${e.revert.name}(${(e.revert.args ?? []).map(String).join(", ")})`
      : (e.shortMessage ?? String(err)).slice(0, 200);
    return { reverted: true, reason };
  }
}

export function sepoliaProvider(rpcUrl: string): ethers.JsonRpcProvider {
  const net = ethers.Network.from(11155111);
  const req = new ethers.FetchRequest(rpcUrl);
  req.timeout = 60_000;
  return new ethers.JsonRpcProvider(req, net, { staticNetwork: net });
}

export const MANIFEST_PATH = path.resolve(process.cwd(), "../contracts/deployments.ensv2Sepolia.json");

export function readManifest(): Record<string, any> {
  return fs.existsSync(MANIFEST_PATH) ? JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8")) : {};
}

export function writeManifest(patch: Record<string, unknown>): void {
  const out = { ...readManifest(), ...patch };
  fs.writeFileSync(MANIFEST_PATH, JSON.stringify(out, null, 2));
  console.log(`[ko-rema] Saved manifest ${MANIFEST_PATH}`);
}

/** Decodes custom errors from the ENSv2 contracts for readable proof output. */
export const ENSV2_ERRORS = [
  "error EACUnauthorizedAccountRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error EACCannotGrantRoles(uint256 resource, uint256 roleBitmap, address account)",
  "error LabelAlreadyRegistered(string label)",
  "error LabelAlreadyReserved(string label)",
  "error CannotSetPastExpiry(uint64 expiry)",
  "error LabelExpired(uint256 tokenId)",
  "error TransferDisallowed(uint256 tokenId, address from)",
  "error InvalidEVMAddress(bytes addressBytes)",
  "error UnsupportedResolverProfile(bytes4 selector)",
] as const;
