/**
 * A second agent ("Treasury Bot") with its own HCS-10 identity discovers Ko-Rema,
 * opens an HCS-10 connection and asks it two questions over Hedera consensus.
 *
 * Usage: npm --workspace=agent run ask:korema [-- "custom question" ...]
 * Needs Ko-Rema's listener running somewhere (Render or a local agent).
 */
import { AgentBuilder, AIAgentCapability } from "@hashgraphonline/standards-sdk";
import { hashscan, readDeployments, saveDeployments } from "./hcs10-common.js";
import { ensureHcs10Identity, identityClient } from "./hcs10-identity.js";

const DEFAULT_QUESTIONS = [
  "what is 50000 SAUCE really worth?",
  JSON.stringify({ op: "quote", market: "hbar", collateral: 2000, usdc: 60 }),
];

function treasuryBot(): AgentBuilder {
  return new AgentBuilder()
    .setName("Treasury Bot")
    .setBio("Manages a small treasury on Hedera and asks Ko-Rema before borrowing against its tokens.")
    .setAgentType("autonomous")
    .setModel("rules")
    .setCapabilities([AIAgentCapability.WORKFLOW_AUTOMATION, AIAgentCapability.MULTI_AGENT_COORDINATION]);
}

/** Find Ko-Rema: deployments file first, then its account's HCS-11 profile (account memo). */
async function discoverKoRema(client: any): Promise<{ accountId: string; inboundTopicId: string; via: string }> {
  const d = readDeployments();
  const accountId = process.env.KOREMA_ACCOUNT_ID?.trim() || d.agent?.accountId;
  if (!accountId) throw new Error("Ko-Rema's account id is unknown. Run register-hcs10.ts first or set KOREMA_ACCOUNT_ID.");
  try {
    const profile = await client.retrieveProfile(accountId, true);
    const inbound = profile?.topicInfo?.inboundTopic ?? profile?.profile?.inboundTopicId;
    if (profile?.success && inbound) {
      return { accountId, inboundTopicId: inbound, via: `HCS-11 profile of ${accountId} (${profile.profile?.display_name ?? "?"})` };
    }
  } catch {
    /* fall through */
  }
  if (d.agent?.inboundTopicId) return { accountId, inboundTopicId: d.agent.inboundTopicId, via: "deployments.hcs10.json" };
  throw new Error("Could not find Ko-Rema's inbound topic");
}

function opOf(m: any): string {
  return m?.op ?? "";
}

async function waitForReply(client: any, topicId: string, afterSeq: number, myAccount: string, timeoutMs: number): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const { messages } = await client.getMessages(topicId, afterSeq > 0 ? { sequenceNumber: afterSeq } : undefined);
    const reply = messages.find(
      (m: any) => opOf(m) === "message" && Number(m.sequence_number) > afterSeq && !String(m.operator_id ?? "").endsWith(`@${myAccount}`)
    );
    if (reply) {
      let text = reply.data;
      if (typeof text === "string" && text.startsWith("hcs://1/")) {
        const c = await client.getMessageContent(text);
        text = typeof c === "string" ? c : Buffer.from(c).toString("utf8");
      }
      return { ...reply, text };
    }
    await new Promise((r) => setTimeout(r, 3000));
  }
  return null;
}

async function main() {
  const questions = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_QUESTIONS;

  const me = await ensureHcs10Identity({
    role: "client",
    envPrefix: "HCS10_CLIENT",
    initialBalanceHbar: 15,
    builder: treasuryBot,
  });
  const client: any = identityClient(me.accountId, me.privateKey);
  console.log(`Treasury Bot ${me.accountId} (inbound ${me.inboundTopicId})`);

  const korema = await discoverKoRema(client);
  console.log(`Found Ko-Rema ${korema.accountId}, inbound ${korema.inboundTopicId}, via ${korema.via}`);

  // Open the connection
  const req = await client.submitConnectionRequest(korema.inboundTopicId, "Treasury Bot wants to check collateral before borrowing");
  const requestId = req.topicSequenceNumber.toNumber();
  console.log(`Connection request #${requestId} sent, waiting for Ko-Rema to accept...`);
  const conf = await client.waitForConnectionConfirmation(korema.inboundTopicId, requestId, 40, 3000, true);
  const topic = conf.connectionTopicId;
  console.log(`Connected on topic ${topic}  ${hashscan("topic", topic)}\n`);

  const transcript: any[] = [];
  for (const q of questions) {
    const before = await client.getMessages(topic);
    const lastSeq = before.messages.reduce((mx: number, m: any) => Math.max(mx, Number(m.sequence_number) || 0), 0);
    console.log(`Treasury Bot > ${q}`);
    const t0 = Date.now();
    await client.sendMessage(topic, q, "treasury-bot:question");
    const reply = await waitForReply(client, topic, lastSeq, me.accountId, 120_000);
    const secs = ((Date.now() - t0) / 1000).toFixed(1);
    if (!reply) {
      console.log(`Ko-Rema      > (no answer within 120s)\n`);
      transcript.push({ question: q, answer: null });
      continue;
    }
    console.log(`Ko-Rema      > ${reply.text}\n               (${secs}s, seq ${reply.sequence_number})\n`);
    transcript.push({ question: q, answer: reply.text, seconds: Number(secs), sequenceNumber: reply.sequence_number });
  }

  const d = readDeployments();
  d.conversations = [
    ...(d.conversations ?? []).slice(-4),
    {
      at: new Date().toISOString(),
      from: me.accountId,
      to: korema.accountId,
      connectionTopicId: topic,
      hashscan: hashscan("topic", topic),
      transcript,
    },
  ];
  saveDeployments(d);
  process.exit(0);
}

main().catch((err) => {
  console.error("[ask-korema] failed:", (err as Error).message);
  process.exit(1);
});
