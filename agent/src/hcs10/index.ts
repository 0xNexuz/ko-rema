export { startHcs10Listener } from "./listener.js";
export type { KoRemaBrain, Hcs10ListenerOptions } from "./listener.js";
export { parseRequest, HELP_TEXT } from "./parser.js";
export type { ParsedRequest, HcsMarketKey } from "./parser.js";
export { buildReply } from "./format.js";

import * as fs from "fs";
import * as path from "path";
import { startHcs10Listener, KoRemaBrain } from "./listener.js";

/** Falls back to contracts/deployments.hcs10.json (committed with the repo) for the inbound topic. */
function readDeployedInboundTopic(accountId?: string): string | undefined {
  const candidates = [
    path.resolve(process.cwd(), "contracts/deployments.hcs10.json"),
    path.resolve(process.cwd(), "../contracts/deployments.hcs10.json"),
  ];
  for (const file of candidates) {
    try {
      const json = JSON.parse(fs.readFileSync(file, "utf8"));
      const agent = json?.agent;
      if (agent?.inboundTopicId && (!accountId || agent.accountId === accountId)) {
        return agent.inboundTopicId as string;
      }
    } catch {
      /* try next */
    }
  }
  return undefined;
}

let active: { stop(): void; status(): object } | null = null;

/** Live listener status for /health (null when HCS-10 is disabled). */
export function hcs10Status(): object | null {
  return active ? active.status() : null;
}

/**
 * Starts the listener from HCS10_* env vars. Never throws: returns null when the
 * env is missing or the SDK fails, so the agent always boots.
 */
export async function startHcs10FromEnv(
  brain: KoRemaBrain
): Promise<{ stop(): void; status(): object } | null> {
  const accountId = process.env.HCS10_AGENT_ACCOUNT_ID?.trim();
  const privateKey = process.env.HCS10_AGENT_PRIVATE_KEY?.trim();
  const inboundTopicId =
    process.env.HCS10_AGENT_INBOUND_TOPIC_ID?.trim() || readDeployedInboundTopic(accountId);
  if (!accountId || !privateKey || !inboundTopicId) {
    console.log("[hcs10] HCS10_AGENT_* env not set, HCS-10 listener disabled");
    return null;
  }
  try {
    active = await startHcs10Listener(brain, {
      network: process.env.HEDERA_NETWORK === "mainnet" ? "mainnet" : "testnet",
      accountId,
      privateKey,
      inboundTopicId,
      pollMs: Number(process.env.HCS10_POLL_MS) || 6000,
    });
    return active;
  } catch (err) {
    console.warn(`[hcs10] listener failed to start: ${(err as Error)?.message ?? err}`);
    return null;
  }
}
