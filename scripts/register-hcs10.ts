/**
 * Registers Ko-Rema as an HCS-10 (OpenConvAI) agent on Hedera with an HCS-11 profile,
 * an HCS-14 UAID, and a listing in the Hashgraph Online guarded registry.
 * Idempotent: rerun safely, it resumes from contracts/deployments.hcs10.json.
 *
 * Usage: npm --workspace=agent run register:hcs10
 */
import { AgentBuilder, AIAgentCapability } from "@hashgraphonline/standards-sdk";
import { HCS11Client } from "@hashgraphonline/standards-sdk";
import { DEPLOYMENTS_FILE, hashscan, network, readDeployments, saveDeployments } from "./hcs10-common.js";
import { registerInBroker } from "./hcs10-broker.js";
import { ensureHcs10Identity } from "./hcs10-identity.js";

export const KOREMA_BIO =
  "Lends USDC on Hedera against HBARX, HBAR and SAUCE at what the collateral would really sell for. Ask me what collateral is really worth or whether a price move is real.";

function korema(): AgentBuilder {
  return new AgentBuilder()
    .setName("Ko-Rema")
    .setAlias("korema")
    .setBio(KOREMA_BIO)
    .setAgentType("autonomous")
    .setModel("ko-rema-exit-pricing-v1")
    .setCreator("Ko-Rema")
    .setCapabilities([
      AIAgentCapability.MARKET_INTELLIGENCE,
      AIAgentCapability.TRANSACTION_ANALYTICS,
      AIAgentCapability.FRAUD_DETECTION,
      AIAgentCapability.SECURITY_MONITORING,
      AIAgentCapability.DATA_INTEGRATION,
      AIAgentCapability.KNOWLEDGE_RETRIEVAL,
      AIAgentCapability.MULTI_AGENT_COORDINATION,
    ])
    .addSocial("website", "https://korema.vercel.app")
    .addProperty("website", "https://korema.vercel.app")
    .addProperty("ens", "agent.ko-rema.eth")
    .addProperty("category", "defi-lending")
    .addProperty("markets", ["hbarx", "hbar", "sauce"])
    .addProperty("ops", ["assess", "quote", "markets"])
    .addProperty(
      "examples",
      [
        "what is 50000 SAUCE really worth?",
        '{"op":"quote","market":"hbar","collateral":2000,"usdc":60}',
        '{"op":"markets"}',
      ]
    );
}

async function main() {
  const res = await ensureHcs10Identity({
    role: "agent",
    envPrefix: "HCS10_AGENT",
    initialBalanceHbar: 30,
    builder: korema,
  });

  // HOL Registry Broker listing: issues the HCS-14 UAID (0 credits for hcs-10 agents at time of writing).
  const d = readDeployments();
  const rec: Record<string, any> = d.agent ?? {};
  if (!rec.registryBroker?.uaid) {
    try {
      const h11: any = new HCS11Client({ network: network(), auth: { operatorId: "0.0.0" } } as any);
      const fetched = await h11.fetchProfileByAccountId(res.accountId, network());
      if (!fetched?.profile) throw new Error(fetched?.error ?? "profile not resolvable yet");
      const broker = await registerInBroker({
        accountId: res.accountId,
        privateKey: res.privateKey,
        network: network(),
        profile: fetched.profile,
        inboundTopicId: res.inboundTopicId,
      });
      rec.registryBroker = {
        baseUrl: broker.baseUrl,
        status: broker.registration?.status ?? broker.final?.status ?? broker.skipped,
        uaid: broker.uaid,
        agentId: broker.registration?.agentId,
        attemptId: broker.registration?.attemptId,
        creditsCharged: broker.quote?.requiredCredits,
      };
      if (broker.uaid) rec.uaid = broker.uaid;
    } catch (err) {
      rec.registryBroker = { error: (err as Error).message.slice(0, 300) };
    }
    d.agent = rec;
    saveDeployments(d);
  }

  console.log("\nKo-Rema HCS-10 agent");
  console.log(`  account   ${res.accountId}  ${hashscan("account", res.accountId)}`);
  console.log(`  inbound   ${res.inboundTopicId}  ${hashscan("topic", res.inboundTopicId)}`);
  console.log(`  outbound  ${res.outboundTopicId}  ${hashscan("topic", res.outboundTopicId)}`);
  if (res.profileTopicId) console.log(`  profile   ${res.profileTopicId}  ${hashscan("topic", res.profileTopicId)}`);
  console.log(
    `  registry  ${rec.registryBroker?.uaid ? "listed in the HOL Registry Broker" : `not listed: ${rec.registryBroker?.error ?? rec.registryBroker?.status}`}`
  );
  console.log(`  uaid      ${rec.uaid ?? res.uaid ?? "(none)"}`);
  console.log(`  saved to  ${DEPLOYMENTS_FILE}`);
  process.exit(0);
}

main().catch((err) => {
  console.error("[hcs10] registration failed:", (err as Error).message);
  process.exit(1);
});
