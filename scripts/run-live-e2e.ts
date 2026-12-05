import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import {
  ERC20_MINIMAL_ABI,
  HEDERA_MAINNET_CONTRACTS,
  LOAN_BOOK_ABI,
  MOCK_ORACLE_ABI,
} from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { EnsV2Adapter } from "../agent/src/adapters/ensv2.js";
import { HcsPublisher } from "../agent/src/adapters/hcs.js";
import { MarketDataService } from "../agent/src/adapters/marketData.js";
import { OracleAdapter } from "../agent/src/adapters/oracle.js";
import { SaucerSwapV2Adapter } from "../agent/src/adapters/saucerswapV2.js";
import { SaucerSwapV3Adapter } from "../agent/src/adapters/saucerswapV3.js";
import { StrategyAgent } from "../agent/src/adapters/strategyAgent.js";
import { DefenseLoop } from "../agent/src/loops/defense.js";
import { LoanStore } from "../agent/src/loops/loanStore.js";
import { UnderwritingLoop } from "../agent/src/loops/underwrite.js";

/**
 * Full Live End-to-End Verification Script (Hedera Testnet + Live SaucerSwap Mainnet V2/V3
 * + Live HCS + Live GLM AI Strategy Brain + Live Sepolia ENSv2 EAC):
 *
 *  Phase A: Normal Loan Lifecycle (2,000 tHBARX -> live GLM strategy -> live HCS -> LoanBook.approveLoan -> ENSv2 sync)
 *  Phase B: Exact July 11, 2026 Bonzo Finance Exploit Replay (250 tSAUCE + 1e30 MockOracle spike ->
 *           live SaucerSwap exit check -> HCS proof -> LoanBook.rejectLoan + pauseMarket ->
 *           ENSv2 sauce.ko-rema.eth status=paused + agent.ko-rema.eth attacksBlocked=1)
 *
 * Usage: tsx ../scripts/run-live-e2e.ts
 */
async function main() {
  const config = loadConfig();
  if (config.hederaNetwork !== "testnet") {
    throw new Error("run-live-e2e.ts must run against Hedera Testnet.");
  }

  const hederaNet = ethers.Network.from(296);
  const provider = new ethers.JsonRpcProvider(config.hederaRpcUrl, hederaNet, {
    staticNetwork: hederaNet,
  });
  const signer = new ethers.Wallet(config.hederaPrivateKey, provider);

  const mockOracle = new ethers.Contract(config.mockOracleAddress, MOCK_ORACLE_ABI, signer);
  const loanBook = new ethers.Contract(config.loanBookAddress, LOAN_BOOK_ABI, signer);

  const v2 = new SaucerSwapV2Adapter(
    HEDERA_MAINNET_CONTRACTS.rpcUrl,
    HEDERA_MAINNET_CONTRACTS.saucerSwapV2QuoterAddress,
    295
  );
  const v3 = new SaucerSwapV3Adapter(HEDERA_MAINNET_CONTRACTS.saucerSwapV3OrderbookApi);
  const oracle = new OracleAdapter(config.hederaRpcUrl, config.mockOracleAddress, 296);
  const hcs = new HcsPublisher("testnet", config.hederaAccountId, config.hederaPrivateKey);
  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: 11155111,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: config.ensPermissionedResolverAddress,
    agentPrivateKey: config.ensAgentPrivateKey,
  });
  const strategyAgent = new StrategyAgent(config);
  const marketData = new MarketDataService(config, v2, v3, oracle);
  const loanStore = new LoanStore(config);
  const loop1 = new UnderwritingLoop(config, marketData, hcs, ens, strategyAgent, loanStore);
  const loop2 = new DefenseLoop(config, marketData, hcs, ens, loanStore);

  // Align testnet MockOracle baseline prices with REAL live SaucerSwap mainnet spot prices
  console.log("=== [0] Syncing testnet MockOracle baseline to live SaucerSwap Mainnet prices ===");
  const [hbarxLive, hbarLive, sauceLive] = await Promise.all([
    v2.calibrateLiveMarket("hbarx", config.markets.hbarx.tokenAddress),
    v2.calibrateLiveMarket("hbar", config.markets.hbar.tokenAddress),
    v2.calibrateLiveMarket("sauce", config.markets.sauce.tokenAddress),
  ]);
  console.log("  Live HBARX V2 spot:", hbarxLive.spotPriceUsd, "depth:", hbarxLive.impliedReserveUsdc);
  console.log("  Live HBAR  V2 spot:", hbarLive.spotPriceUsd, "depth:", hbarLive.impliedReserveUsdc);
  console.log("  Live SAUCE V2 spot:", sauceLive.spotPriceUsd, "depth:", sauceLive.impliedReserveUsdc);

  await (await mockOracle.setPrice(config.markets.hbarx.tokenAddress, BigInt(Math.round(hbarxLive.spotPriceUsd * 1e8)))).wait();
  await (await mockOracle.setPrice(config.markets.hbar.tokenAddress, BigInt(Math.round(hbarLive.spotPriceUsd * 1e8)))).wait();
  await (await mockOracle.setPrice(config.markets.sauce.tokenAddress, BigInt(Math.round(sauceLive.spotPriceUsd * 1e8)))).wait();

  // Ensure markets start unpaused
  for (const key of ["hbarx", "hbar", "sauce"] as const) {
    const mInfo = await loanBook.markets(config.markets[key].tokenAddress);
    if (mInfo.paused) {
      await (await loanBook.unpauseMarket(config.markets[key].tokenAddress, "E2E_RESET", "reset")).wait();
    }
  }

  // PHASE A: Normal Live Underwritten Loan on Hedera Testnet
  console.log("\n=== [PHASE A] Live Normal Loan Underwriting (2,000 tHBARX -> $60 tUSDC) ===");
  const hbarxErc20 = new ethers.Contract(config.markets.hbarx.tokenAddress, ERC20_MINIMAL_ABI, signer);
  const hbarxColRaw = ethers.parseUnits("2000", config.markets.hbarx.decimals);
  const hbarxReqRaw = ethers.parseUnits("60", 6);
  await (await hbarxErc20.approve(config.loanBookAddress, hbarxColRaw)).wait();
  const reqATx = await loanBook.requestLoan(config.markets.hbarx.tokenAddress, hbarxColRaw, hbarxReqRaw);
  const reqARc = await reqATx.wait();
  const loanIdA = Number(await loanBook.nextLoanId()) - 1;
  console.log(`  Loan #${loanIdA} requested on Hedera Testnet tx=${reqARc?.hash ?? reqATx.hash}`);

  const resA = await loop1.processOnChainLoan({
    loanId: loanIdA,
    borrower: signer.address,
    marketKey: "hbarx",
    collateralAmount: 2000,
    requestedUsdc: 60,
  });
  console.log("  Phase A Decision   :", resA.decision.action, "| Strategy:", resA.decision.strategy?.strategyAction, `(${resA.decision.strategy?.modelUsed})`);
  console.log("  Phase A Approved   :", `$${resA.decision.approvedUsdc.toFixed(2)} USDC | Haircut: ${(resA.decision.haircutBps / 100).toFixed(2)}%`);
  console.log("  Phase A HCS Proof  :", resA.hcsMessage.hcsRef, "tx:", resA.hcsMessage.transactionId);
  console.log("  Phase A LoanBook Tx:", resA.onChainTxHash);
  console.log("  Phase A ENSv2 Agent:", resA.ensAgentTxHash);
  console.log("  Phase A Reasoning  :", resA.decision.explanation);

  // Run Loop 2 Defense sync to push real SaucerSwap V2/V3 haircut/maxLTV/capacity onto Sepolia ENSv2
  console.log("\n=== [PHASE A.2] Live Loop 2 Market Sync -> Publishing Real Depth to Sepolia ENSv2 ===");
  const defenseReport = await loop2.runCycle();
  console.log("  ENSv2 Market Updates:", defenseReport.ensUpdates);

  // PHASE B: Exact July 11, 2026 Bonzo Finance Exploit Vector Replay (250 SAUCE + 1e30 Oracle Spike)
  console.log("\n=== [PHASE B] TESTNET REPLAY: JULY 11, 2026 BONZO EXPLOIT (250 SAUCE -> 1e30 ORACLE SPIKE) ===");
  const sauceToken = config.markets.sauce.tokenAddress;
  const spikeTx = await mockOracle.setPrice(sauceToken, 10n ** 30n);
  const spikeRc = await spikeTx.wait();
  console.log(`  MockOracle spiked to 1e30 tx=${spikeRc?.hash ?? spikeTx.hash}`);

  const sauceErc20 = new ethers.Contract(sauceToken, ERC20_MINIMAL_ABI, signer);
  const sauceColRaw = ethers.parseUnits("250", config.markets.sauce.decimals);
  const sauceReqRaw = ethers.parseUnits("500", 6);
  await (await sauceErc20.approve(config.loanBookAddress, sauceColRaw)).wait();
  const reqBTx = await loanBook.requestLoan(sauceToken, sauceColRaw, sauceReqRaw);
  const reqBRc = await reqBTx.wait();
  const loanIdB = Number(await loanBook.nextLoanId()) - 1;
  console.log(`  Exploit Loan #${loanIdB} submitted (250 SAUCE -> $500 USDC) tx=${reqBRc?.hash ?? reqBTx.hash}`);

  const resB = await loop1.processOnChainLoan({
    loanId: loanIdB,
    borrower: signer.address,
    marketKey: "sauce",
    collateralAmount: 250,
    requestedUsdc: 500,
  });
  console.log("  Phase B Verdict    :", resB.decision.action, `(${resB.decision.reasonCode})`);
  console.log("  Phase B Strategy   :", resB.decision.strategy?.strategyAction, "| Guardrail Clamped:", resB.decision.strategy?.clampedByGuardrail);
  console.log("  Phase B Real Exit  :", `$${resB.decision.exitQuote.bestExitUsdc.toFixed(4)} USDC (250 SAUCE on live SaucerSwap)`);
  console.log("  Phase B HCS Proof  :", resB.hcsMessage.hcsRef, "tx:", resB.hcsMessage.transactionId);
  console.log("  Phase B Pause Tx   :", resB.onChainTxHash);
  console.log("  Phase B ENSv2 Pause:", resB.ensMarketTxHash);
  console.log("  Phase B ENSv2 Agent:", resB.ensAgentTxHash);
  console.log("  Phase B Reasoning  :", resB.decision.explanation);

  // Verify ENSv2 readback directly after exploit pause
  const sauceEnsAfter = await ens.readMarketRecords(config.markets.sauce.ensName);
  const agentEnsAfter = await ens.readAgentIdentity(config.agentEnsName);
  console.log("\n=== [FINAL ENSIP-10 ON-CHAIN VERIFICATION] ===");
  console.log("  sauce.ko-rema.eth :", sauceEnsAfter);
  console.log("  agent.ko-rema.eth :", agentEnsAfter);

  const proof = {
    executedAt: new Date().toISOString(),
    normalLoan: {
      loanId: loanIdA,
      requestTx: reqARc?.hash ?? reqATx.hash,
      approveTx: resA.onChainTxHash,
      approvedUsdc: resA.decision.approvedUsdc,
      strategyAction: resA.decision.strategy?.strategyAction,
      strategyModel: resA.decision.strategy?.modelUsed,
      hcsRef: resA.hcsMessage.hcsRef,
      hcsTxId: resA.hcsMessage.transactionId,
      ensAgentTx: resA.ensAgentTxHash,
      reasoning: resA.decision.explanation,
    },
    defenseEnsUpdates: defenseReport.ensUpdates,
    bonzoExploitReplay: {
      label: "TESTNET_MOCK_ORACLE_REPLAY_JULY_11_2026_BONZO_VECTOR",
      loanId: loanIdB,
      oracleSpikeTx: spikeRc?.hash ?? spikeTx.hash,
      requestTx: reqBRc?.hash ?? reqBTx.hash,
      rejectAndPauseTx: resB.onChainTxHash,
      realSaucerSwapExitUsdc: resB.decision.exitQuote.bestExitUsdc,
      hcsRef: resB.hcsMessage.hcsRef,
      hcsTxId: resB.hcsMessage.transactionId,
      ensMarketPauseTx: resB.ensMarketTxHash,
      ensAgentUpdateTx: resB.ensAgentTxHash,
      sauceEnsStateAfter: sauceEnsAfter,
      agentEnsStateAfter: agentEnsAfter,
      reasoning: resB.decision.explanation,
    },
  };

  const outPath = path.resolve(process.cwd(), "../contracts/live-verification-proof.json");
  fs.writeFileSync(outPath, JSON.stringify(proof, null, 2));
  console.log(`\n[ko-rema] Saved full live verification proof to ${outPath}`);
  hcs.close();
}

main().catch((err) => {
  console.error("[ko-rema/live-e2e] Failed:", err);
  process.exit(1);
});
