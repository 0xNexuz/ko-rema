/**
 * Shared helpers for the HCS-10 scripts: .env loading/writing (never printing secrets)
 * and the contracts/deployments.hcs10.json record.
 */
import * as dotenv from "dotenv";
import * as fs from "fs";
import * as path from "path";
import { fileURLToPath } from "url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const ENV_FILE = path.join(ROOT, ".env");
export const DEPLOYMENTS_FILE = path.join(ROOT, "contracts", "deployments.hcs10.json");

dotenv.config({ path: ENV_FILE });

export function requireEnv(name: string): string {
  const v = process.env[name]?.trim();
  if (!v) throw new Error(`Missing ${name} in .env`);
  return v;
}

/** Upserts KEY=value lines in .env without echoing values. */
export function writeEnv(values: Record<string, string>): void {
  let text = fs.existsSync(ENV_FILE) ? fs.readFileSync(ENV_FILE, "utf8") : "";
  for (const [key, value] of Object.entries(values)) {
    const line = `${key}=${value}`;
    const re = new RegExp(`^${key}=.*$`, "m");
    if (re.test(text)) text = text.replace(re, () => line);
    else text = `${text.replace(/\s*$/, "")}\n${line}\n`;
    process.env[key] = value;
  }
  fs.writeFileSync(ENV_FILE, text);
  console.log(`[env] wrote ${Object.keys(values).join(", ")} to .env`);
}

export interface Hcs10Deployments {
  network: string;
  updatedAt?: string;
  agent?: Record<string, any>;
  client?: Record<string, any>;
  conversations?: any[];
}

export function readDeployments(): Hcs10Deployments {
  try {
    return JSON.parse(fs.readFileSync(DEPLOYMENTS_FILE, "utf8"));
  } catch {
    return { network: process.env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet" };
  }
}

export function saveDeployments(d: Hcs10Deployments): void {
  d.updatedAt = new Date().toISOString();
  fs.writeFileSync(DEPLOYMENTS_FILE, JSON.stringify(d, null, 2) + "\n");
}

export function network(): "testnet" | "mainnet" {
  return process.env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet";
}

export function hashscan(kind: "account" | "topic" | "transaction", id: string): string {
  return `https://hashscan.io/${network()}/${kind}/${id}`;
}

export function operatorKeyType(key: string): "ecdsa" | "ed25519" {
  return key.startsWith("0x") || key.startsWith("3030") ? "ecdsa" : "ed25519";
}

/** Strips secrets out of SDK registration state before it is persisted. */
export function sanitizeState(state: any): any {
  if (!state || typeof state !== "object") return state;
  const { agentMetadata, ...rest } = state;
  return JSON.parse(JSON.stringify(rest, (k, v) => (/private/i.test(k) ? undefined : v)));
}
