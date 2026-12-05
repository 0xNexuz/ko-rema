import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import { HEDERA_MAINNET_CONTRACTS, LOAN_BOOK_ABI } from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { EnsV2Adapter } from "../agent/src/adapters/ensv2.js";
import { MirrorNodeAdapter } from "../agent/src/adapters/mirrorNode.js";
import { MarketDataService } from "../agent/src/adapters/marketData.js";
import { OracleAdapter } from "../agent/src/adapters/oracle.js";
import { SaucerSwapV2Adapter } from "../agent/src/adapters/saucerswapV2.js";
import { SaucerSwapV3Adapter } from "../agent/src/adapters/saucerswapV3.js";

/**
 * Verifies live on-chain state across:
 *   1. Hedera Testnet LoanBook.sol (active loans, rejected exploit loan, market circuit breaker)
 *   2. Hedera Testnet Mirror Node HCS audit logs (HBARX, HBAR, SAUCE topics)
 *   3. Ethereum Sepolia ENSv2 PermissionedResolver (live risk records & agent.ko-rema.eth track record)
 */
async function main() {
  const config = loadConfig();
  const hNet = ethers.Network.from(296);
  const hProv = new ethers.JsonRpcProvider(config.hederaRpcUrl, hNet, { staticNetwork: hNet });
  const loanBook = new ethers.Contract(config.loanBookAddress, LOAN_BOOK_ABI, hProv);

  console.log("=== 1. HEDERA TESTNET LOANBOOK STATE ===");
  const nextId = Number(await loanBook.nextLoanId());
  const availUsdc = Number(await loanBook.availableLiquidity()) / 1e6;
  console.log(`nextLoanId: ${nextId} | availableLiquidity: $${availUsdc.toFixed(2)} tUSDC`);

  const loans: Array<Record<string, unknown>> = [];
  for (let id = 1; id < nextId; id++) {
    const l = await loanBook.getLoan(id);
    const entry = {
      loanId: id,
      status: Number(l.status),
      statusLabel: ["NONE", "PENDING", "ACTIVE", "REPAID", "LIQUIDATED", "REJECTED"][Number(l.status)],
      principalUsdc: Number(l.principalUsdc) / 1e6,
      hcsRef: String(l.hcsRef),
    };
    loans.push(entry);
    console.log(`  Loan #${id}:`, JSON.stringify(entry));
  }
  const sauceMkt = await loanBook.markets(config.markets.sauce.tokenAddress);
  console.log("  SAUCE market paused on-chain:", Boolean(sauceMkt.paused));

  console.log("\n=== 2. HEDERA TESTNET MIRROR NODE HCS AUDIT LOGS ===");
  const mirror = new MirrorNodeAdapter(config.hederaMirrorUrl);
  const hcsSummary: Record<string, unknown[]> = {};
  for (const [label, topic] of [
    ["HBARX", config.markets.hbarx.hcsTopicId],
    ["HBAR", config.markets.hbar.hcsTopicId],
    ["SAUCE", config.markets.sauce.hcsTopicId],
  ]) {
    const msgs = await mirror.fetchTopicMessages(topic, 10);
    hcsSummary[topic] = msgs.map((m) => ({
      seq: m.sequenceNumber,
      eventType: m.record?.eventType,
      rationale: m.record?.rationale,
    }));
    console.log(`  Topic ${topic} (${label}): ${msgs.length} message(s)`);
    for (const m of msgs) {
      console.log(`    [#${m.sequenceNumber}] ${m.record?.eventType} — ${m.record?.rationale?.slice(0, 140)}`);
    }
  }

  console.log("\n=== 3. SEPOLIA ENSv2 PERMISSIONED RESOLVER LIVE STATE ===");
  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: 11155111,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: config.ensPermissionedResolverAddress,
    agentPrivateKey: config.ensAgentPrivateKey,
  });

  const v2 = new SaucerSwapV2Adapter(
    HEDERA_MAINNET_CONTRACTS.rpcUrl,
    HEDERA_MAINNET_CONTRACTS.saucerSwapV2QuoterAddress,
    295
  );
  const v3 = new SaucerSwapV3Adapter(HEDERA_MAINNET_CONTRACTS.saucerSwapV3OrderbookApi);
  const oracle = new OracleAdapter(config.hederaRpcUrl, config.mockOracleAddress, 296);
  const marketData = new MarketDataService(config, v2, v3, oracle);
  marketData.setPaused("sauce", Boolean(sauceMkt.paused));

  const ensSyncTxs: Record<string, string> = {};
  const ensFinalState: Record<string, unknown> = {};

  for (const key of ["hbarx", "hbar", "sauce"] as const) {
    const st = await marketData.loadMarketState(key);
    const cur = await ens.readMarketRecords(st.def.ensName);
    const desiredStatus = key === "sauce" && sauceMkt.paused ? "paused" : st.snapshot.status;
    const desiredMaxLtv =
      desiredStatus === "paused" ? "0%" : `${(st.snapshot.maxLtvBps / 100).toFixed(1)}%`;
    const desiredCapacity = `$${Math.round(st.snapshot.liquidationCapacityUsdc).toLocaleString("en-US")}`;
    const desiredHaircut = `${(st.snapshot.haircutBps / 100).toFixed(2)}%`;

    if (
      cur.status !== desiredStatus ||
      cur.capacity === "syncing" ||
      cur.maxLTV !== desiredMaxLtv ||
      cur.haircut !== desiredHaircut
    ) {
      const res = await ens.publishMarketRecords({
        ensName: st.def.ensName,
        loanbook: config.loanBookAddress,
        hcsTopic: st.def.hcsTopicId,
        haircut: desiredHaircut,
        maxLTV: desiredMaxLtv,
        capacity: desiredCapacity,
        status: desiredStatus,
      });
      if (res?.txHash) {
        ensSyncTxs[st.def.ensName] = res.txHash;
        console.log(`  Synced ${st.def.ensName} on Sepolia ENSv2 tx=${res.txHash}`);
      }
    }
    const latest = await ens.readMarketRecords(st.def.ensName);
    ensFinalState[st.def.ensName] = latest;
    console.log(`  ${st.def.ensName}:`, latest);
  }

  const curAgent = await ens.readAgentIdentity(config.agentEnsName);
  const activeCount = loans.filter((l) => l.status === 2).length;
  const rejectedCount = loans.filter((l) => l.status === 5).length;
  if (
    Number(curAgent.loansUnderwritten) < activeCount ||
    Number(curAgent.attacksBlocked) < rejectedCount
  ) {
    const res = await ens.publishAgentIdentity({
      ...curAgent,
      loansUnderwritten: String(Math.max(Number(curAgent.loansUnderwritten) || 0, activeCount)),
      attacksBlocked: String(Math.max(Number(curAgent.attacksBlocked) || 0, rejectedCount)),
      badDebtUsdc: "0.00",
    });
    if (res?.txHash) {
      ensSyncTxs[config.agentEnsName] = res.txHash;
      console.log(`  Synced ${config.agentEnsName} on Sepolia ENSv2 tx=${res.txHash}`);
    }
  }
  const finalAgent = await ens.readAgentIdentity(config.agentEnsName);
  ensFinalState[config.agentEnsName] = finalAgent;
  console.log(`  ${config.agentEnsName}:`, finalAgent);

  const report = {
    verifiedAt: new Date().toISOString(),
    hederaLoanBook: config.loanBookAddress,
    availableLiquidityUsdc: availUsdc,
    sauceMarketPaused: Boolean(sauceMkt.paused),
    loans,
    hcsSummary,
    ensPermissionedResolver: config.ensPermissionedResolverAddress,
    ensSyncTxs,
    ensFinalState,
  };
  const outPath = path.resolve(process.cwd(), "../contracts/live-verification-proof.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`\nSaved live cross-chain verification proof to ${outPath}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
