import { loadConfig } from "../agent/src/config/env.js";
import { HcsPublisher } from "../agent/src/adapters/hcs.js";

/**
 * Provisions live Hedera Consensus Service (HCS) audit topics for the autonomous agent
 * and each collateral market (HBARX, HBAR, SAUCE).
 *
 * Usage: npm --workspace=agent run setup:hcs
 */
async function main() {
  const config = loadConfig();
  const hcs = new HcsPublisher(
    config.hederaNetwork,
    config.hederaAccountId,
    config.hederaPrivateKey
  );

  if (!hcs.isConfigured()) {
    throw new Error(
      "Missing HEDERA_ACCOUNT_ID or HEDERA_PRIVATE_KEY in .env. Supply funded Hedera credentials first."
    );
  }

  console.log(`[ko-rema] Provisioning live HCS topics on Hedera ${config.hederaNetwork}...`);
  const agentTopic = await hcs.createTopic(
    `Ko-Rema Autonomous Agent Identity Audit Log (${config.agentEnsName})`
  );
  const hbarxTopic = await hcs.createTopic(
    `Ko-Rema HBARX Exit-Priced Lending Audit Log (${config.markets.hbarx.ensName})`
  );
  const hbarTopic = await hcs.createTopic(
    `Ko-Rema HBAR Exit-Priced Lending Audit Log (${config.markets.hbar.ensName})`
  );
  const sauceTopic = await hcs.createTopic(
    `Ko-Rema SAUCE Exit-Priced Lending Audit Log (${config.markets.sauce.ensName})`
  );

  console.log("\nAdd these live HCS topic IDs to your .env file:");
  console.log(`HCS_TOPIC_AGENT=${agentTopic}`);
  console.log(`HCS_TOPIC_HBARX=${hbarxTopic}`);
  console.log(`HCS_TOPIC_HBAR=${hbarTopic}`);
  console.log(`HCS_TOPIC_SAUCE=${sauceTopic}`);
  hcs.close();
}

main().catch((err) => {
  console.error("[ko-rema/setup-hcs] Failed:", err);
  process.exit(1);
});
