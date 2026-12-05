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
import { LoanStore } from "../agent/src/loops/loanStore.js";
import { UnderwritingLoop } from "../agent/src/loops/underwrite.js";

/**
 * TESTNET ONLY — Live Replay of the July 11, 2026 Bonzo Finance Oracle Exploit Vector
 *
 * Clearly labeled testnet sandbox replay using deployed MockOracle on Hedera Testnet:
 *   1. Attacker supplies 250 SAUCE (~$3 real SaucerSwap exit value) as collateral.
 *   2. Manipulated testnet MockOracle spikes SAUCE price to 1e30 (8 decimals => $10^22 / SAUCE).
 *   3. Attacker calls LoanBook.requestLoan() on Hedera Testnet requesting $500 USDC.
 *   4. Ko-Rema Loop 1 queries real SaucerSwap exit quote (~$3), flags extreme spot divergence,
 *      posts immutable proof to live HCS topic, calls LoanBook.rejectLoan() + pauseMarket() on
 *      Hedera Testnet, and flips sauce.ko-rema.eth status=paused via ENSv2 EAC.
 *
 * Usage: npm --workspace=agent run demo:attack
 */
async function main() {
  const config = loadConfig();
  if (config.hederaNetwork !== "testnet") {
    throw new Error("Bonzo MockOracle exploit replay MUST run on Hedera Testnet only.");
  }
  if (!config.loanBookAddress || !config.mockOracleAddress || !config.hederaPrivateKey) {
    throw new Error(
      "Missing testnet deployment credentials in .env (LOANBOOK_ADDRESS, MOCK_ORACLE_ADDRESS, HEDERA_PRIVATE_KEY)."
    );
  }

  const hederaNet = ethers.Network.from(296);
  const provider = new ethers.JsonRpcProvider(config.hederaRpcUrl, hederaNet, {
    staticNetwork: hederaNet,
  });
  const signer = new ethers.Wallet(config.hederaPrivateKey, provider);
  const sauceToken = config.markets.sauce.tokenAddress;

  const mockOracle = new ethers.Contract(config.mockOracleAddress, MOCK_ORACLE_ABI, signer);
  const loanBook = new ethers.Contract(config.loanBookAddress, LOAN_BOOK_ABI, signer);
  const sauceErc20 = new ethers.Contract(sauceToken, ERC20_MINIMAL_ABI, signer);

  console.log("=== KO-REMA TESTNET REPLAY: JULY 11, 2026 BONZO FINANCE EXPLOIT VECTOR ===\n");
  console.log("[Label] Network: Hedera Testnet (MockOracle used strictly to reproduce exploit)\n");

  // Step 1 & 2: Spike MockOracle to 1e30 and submit (or resume existing PENDING) 250 SAUCE -> $500 USDC exploit loan
  const exploitPriceE8 = 10n ** 30n;
  const [currentPriceE8] = await mockOracle.getPrice(sauceToken);
  if (BigInt(currentPriceE8) !== exploitPriceE8) {
    console.log("[1] Spiking testnet MockOracle SAUCE price to 1e30...");
    const spikeTx = await mockOracle.setPrice(sauceToken, exploitPriceE8);
    const spikeRc = await spikeTx.wait();
    console.log(`    MockOracle spike tx: ${spikeRc?.hash ?? spikeTx.hash}`);
  } else {
    console.log("[1] Testnet MockOracle SAUCE price already spiked at 1e30.");
  }

  let loanId = Number(await loanBook.nextLoanId()) - 1;
  let existingPending = false;
  if (loanId >= 1) {
    const latest = await loanBook.getLoan(loanId);
    if (
      Number(latest.status) === 1 &&
      String(latest.collateralToken).toLowerCase() === sauceToken.toLowerCase()
    ) {
      existingPending = true;
      console.log(`[2] Resuming existing PENDING exploit Loan #${loanId} (250 SAUCE -> $500 USDC)...`);
    }
  }

  if (!existingPending) {
    const collateralRaw = ethers.parseUnits("250", config.markets.sauce.decimals);
    const requestedUsdcRaw = ethers.parseUnits("500", 6);
    await (await sauceErc20.approve(config.loanBookAddress, collateralRaw)).wait();
    const reqTx = await loanBook.requestLoan(sauceToken, collateralRaw, requestedUsdcRaw);
    const reqRc = await reqTx.wait();
    loanId = Number(await loanBook.nextLoanId()) - 1;
    console.log(
      `[2] Attacker submitted Loan #${loanId} (250 SAUCE -> $500 USDC) tx: ${reqRc?.hash ?? reqTx.hash}`
    );
  }

  // Step 3: Run Ko-Rema Autonomous Loop 1 against live testnet request using REAL Mainnet SaucerSwap liquidity
  const ensChainId = config.ensNetwork === "mainnet" ? 1 : 11155111;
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
    chainId: ensChainId,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: config.ensPermissionedResolverAddress,
    agentPrivateKey: config.ensAgentPrivateKey,
  });
  const strategyAgent = new StrategyAgent(config);
  const marketData = new MarketDataService(config, v2, v3, oracle);
  const loanStore = new LoanStore(config);
  const loop1 = new UnderwritingLoop(config, marketData, hcs, ens, strategyAgent, loanStore);

  const res = await loop1.processOnChainLoan({
    loanId,
    borrower: signer.address,
    marketKey: "sauce",
    collateralAmount: 250,
    requestedUsdc: 500,
  });

  console.log("\n=== AGENT VERDICT (LIVE ON-CHAIN + HCS + ENSv2) ===");
  console.log("Action           :", res.decision.action, `(${res.decision.reasonCode})`);
  console.log("Real Exit Value  :", `$${res.decision.exitQuote.bestExitUsdc.toFixed(2)}`);
  console.log("Circuit Breaker  :", res.decision.circuitBreakerTriggered ? "TRIPPED -> MARKET PAUSED" : "inactive");
  console.log("HCS Proof Ref    :", res.hcsMessage.hcsRef, `(tx ${res.hcsMessage.transactionId})`);
  console.log("Hedera Pause Tx  :", res.onChainTxHash);
  console.log("ENSv2 Market Tx  :", res.ensMarketTxHash);
  console.log("ENSv2 Agent Tx   :", res.ensAgentTxHash);
  console.log("Strategy Note    :", res.decision.explanation);
  hcs.close();
}

main().catch((err) => {
  console.error("[ko-rema/demo-attack] Failed:", err);
  process.exit(1);
});
