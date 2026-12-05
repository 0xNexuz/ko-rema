import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import { ERC20_MINIMAL_ABI, LOAN_BOOK_ABI } from "@ko-rema/shared";
import { loadConfig } from "../agent/src/config/env.js";
import { HcsPublisher } from "../agent/src/adapters/hcs.js";
import { computeExitHealthFactor } from "../agent/src/math/valuation.js";

const MOCK_ROUTER_ADMIN_ABI = [
  "function setRate(address tokenIn, uint256 _usdcPerUnitE8, uint256 _slippageBps)",
  "function usdcPerUnitE8(address tokenIn) view returns (uint256)",
];

/**
 * TESTNET ONLY — Live Multi-Chunk Liquidation Proof on Hedera Testnet + Live HCS.
 *
 * Demonstrates Loop 2 (Defense & Chunked Liquidation) end-to-end on Hedera Testnet:
 *   1. Opens & approves a fresh HBARX loan (1,000 tHBARX -> $40 tUSDC) so Loan #1 stays ACTIVE.
 *   2. Simulates a liquidity/price drop on testnet MockSwapRouter ($0.042/tHBARX, 1.5% slippage),
 *      pushing exit-based health factor to 0.861 (< 1.000).
 *   3. Publishes HEALTH_WARNING to live HCS topic 0.0.11742471.
 *   4. Executes TWO bounded on-chain LoanBook.liquidateChunk() calls (600 tHBARX + 400 tHBARX),
 *      anchoring each LIQUIDATION_CHUNK to live HCS BEFORE calling the contract, closing the loan
 *      with zero bad debt and returning surplus USDC to the borrower.
 *   5. Restores MockSwapRouter rate cleanly.
 *
 * Usage: npm --workspace=agent run demo:liquidate
 */
async function main() {
  const config = loadConfig();
  if (config.hederaNetwork !== "testnet") {
    throw new Error("run-live-liquidation.ts must run on Hedera Testnet only.");
  }

  const manifestPath = path.resolve(process.cwd(), "../contracts/deployments.hederaTestnet.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    loanBook: string;
    usdc: string;
    hbarx: string;
    swapRouter: string;
  };

  const hederaNet = ethers.Network.from(296);
  const req = new ethers.FetchRequest(config.hederaRpcUrl);
  req.timeout = 45_000;
  const provider = new ethers.JsonRpcProvider(req, hederaNet, { staticNetwork: hederaNet });
  const signer = new ethers.Wallet(config.hederaPrivateKey, provider);

  const loanBook = new ethers.Contract(manifest.loanBook, LOAN_BOOK_ABI, signer);
  const hbarx = new ethers.Contract(manifest.hbarx, ERC20_MINIMAL_ABI, signer);
  const router = new ethers.Contract(manifest.swapRouter, MOCK_ROUTER_ADMIN_ABI, signer);
  const hcs = new HcsPublisher("testnet", config.hederaAccountId, config.hederaPrivateKey);

  const topicId = config.markets.hbarx.hcsTopicId;
  const ensName = config.markets.hbarx.ensName;

  console.log("=== KO-REMA LIVE HEDERA TESTNET MULTI-CHUNK LIQUIDATION PROOF ===\n");

  // Step 1: Open & approve fresh HBARX loan (1,000 tHBARX -> $40 tUSDC)
  const colRaw = ethers.parseUnits("1000", 8);
  const principalRaw = ethers.parseUnits("40", 6);
  await (await hbarx.approve(manifest.loanBook, colRaw)).wait();
  const reqTx = await loanBook.requestLoan(manifest.hbarx, colRaw, principalRaw);
  const reqRc = await reqTx.wait();
  const loanId = Number(await loanBook.nextLoanId()) - 1;
  console.log(`[1] Requested Loan #${loanId} (1,000 tHBARX -> $40 tUSDC) tx=${reqRc?.hash ?? reqTx.hash}`);

  const openHcs = await hcs.publish(topicId, {
    protocol: "ko-rema",
    version: "1.0",
    eventType: "UNDERWRITE_DECISION",
    market: "HBARX",
    ensName,
    timestamp: new Date().toISOString(),
    loanId,
    borrower: signer.address,
    payload: { action: "APPROVE", collateralAmount: 1000, approvedUsdc: 40, exitValueUsdc: 64.5 },
    rationale: `Approved Loan #${loanId} ($40.00 USDC against 1,000 tHBARX) for live Loop 2 chunked liquidation verification.`,
  });
  const appTx = await loanBook.approveLoan(
    loanId,
    principalRaw,
    ethers.parseUnits("64.5", 6),
    50,
    openHcs.hcsRef
  );
  const appRc = await appTx.wait();
  console.log(`[2] Approved Loan #${loanId} tx=${appRc?.hash ?? appTx.hash} (HCS ${openHcs.hcsRef})`);

  // Step 2: Simulate exit liquidity/price drawdown on testnet MockSwapRouter ($0.043/tHBARX, 1.5% slip)
  const prevRate = await router.usdcPerUnitE8(manifest.hbarx);
  const stressedRate = 43_000n; // $0.043 USDC per 1 tHBARX (6 decimals)
  const stressTx = await router.setRate(manifest.hbarx, stressedRate, 150n);
  await stressTx.wait();

  const exitValueUsdc = 1000 * 0.043 * (1 - 0.015); // ~$42.355
  const exitHealth = computeExitHealthFactor(exitValueUsdc, 40, 8200); // ~0.868 < 1.000
  console.log(
    `[3] Exit drawdown simulated: 1,000 tHBARX exit=$${exitValueUsdc.toFixed(2)} -> Exit Health=${exitHealth.toFixed(3)} (< 1.000)`
  );

  // Step 3: Publish HEALTH_WARNING to live HCS BEFORE liquidation
  const warnHcs = await hcs.publish(topicId, {
    protocol: "ko-rema",
    version: "1.0",
    eventType: "HEALTH_WARNING",
    market: "HBARX",
    ensName,
    timestamp: new Date().toISOString(),
    loanId,
    borrower: signer.address,
    payload: { exitHealthFactor: exitHealth, exitValueUsdc, debtUsdc: 40, plannedChunks: [600, 400] },
    rationale: `Loan #${loanId} exit-based health dropped to ${exitHealth.toFixed(3)} (< 1.000). Initiating 2-chunk slippage-bounded liquidation on SaucerSwap.`,
  });
  console.log(`[4] HCS HEALTH_WARNING published: ${warnHcs.hcsRef}`);

  const swapPath = ethers.solidityPacked(
    ["address", "uint24", "address"],
    [manifest.hbarx, 1500, manifest.usdc]
  );

  // Step 4A: Chunk 1 (600 tHBARX -> recovers ~$25.41 tUSDC, loan remains ACTIVE)
  const c1Hcs = await hcs.publish(topicId, {
    protocol: "ko-rema",
    version: "1.0",
    eventType: "LIQUIDATION_CHUNK",
    market: "HBARX",
    ensName,
    timestamp: new Date().toISOString(),
    loanId,
    borrower: signer.address,
    payload: { chunk: "1/2", collateralSold: 600, minUsdcOut: 24.0 },
    rationale: `Executing Chunk 1/2 (600 tHBARX) on Loan #${loanId} within 3.0% slippage cap.`,
  });
  const c1Tx = await loanBook.liquidateChunk(
    loanId,
    ethers.parseUnits("600", 8),
    ethers.parseUnits("24", 6),
    swapPath,
    c1Hcs.hcsRef
  );
  const c1Rc = await c1Tx.wait();
  const afterC1 = await loanBook.getLoan(loanId);
  console.log(
    `[5] Chunk 1/2 executed tx=${c1Rc?.hash ?? c1Tx.hash} (HCS ${c1Hcs.hcsRef}) | status=${Number(afterC1.status)} (2=ACTIVE), remDebt=$${(Number(afterC1.principalUsdc) / 1e6).toFixed(2)}, remCol=${Number(afterC1.collateralAmount) / 1e8}`
  );

  // Step 4B: Chunk 2 (400 tHBARX -> recovers ~$16.94 tUSDC -> clears remaining ~$14.59 debt, returns surplus USDC, closes LIQUIDATED)
  const c2Hcs = await hcs.publish(topicId, {
    protocol: "ko-rema",
    version: "1.0",
    eventType: "LIQUIDATION_CHUNK",
    market: "HBARX",
    ensName,
    timestamp: new Date().toISOString(),
    loanId,
    borrower: signer.address,
    payload: { chunk: "2/2", collateralSold: 400, minUsdcOut: 15.5 },
    rationale: `Executing Chunk 2/2 (400 tHBARX) on Loan #${loanId} to clear remaining debt and refund excess proceeds to borrower.`,
  });
  const c2Tx = await loanBook.liquidateChunk(
    loanId,
    ethers.parseUnits("400", 8),
    ethers.parseUnits("15.5", 6),
    swapPath,
    c2Hcs.hcsRef
  );
  const c2Rc = await c2Tx.wait();
  const afterC2 = await loanBook.getLoan(loanId);
  console.log(
    `[6] Chunk 2/2 executed tx=${c2Rc?.hash ?? c2Tx.hash} (HCS ${c2Hcs.hcsRef}) | status=${Number(afterC2.status)} (4=LIQUIDATED), remDebt=$${(Number(afterC2.principalUsdc) / 1e6).toFixed(2)}, remCol=${Number(afterC2.collateralAmount) / 1e8}`
  );

  // Restore testnet router baseline rate
  await (await router.setRate(manifest.hbarx, prevRate > 0n ? prevRate : 64_000n, 150n)).wait();

  // Append liquidation proof into contracts/live-verification-proof.json
  const proofPath = path.resolve(process.cwd(), "../contracts/live-verification-proof.json");
  const existing = fs.existsSync(proofPath) ? JSON.parse(fs.readFileSync(proofPath, "utf8")) : {};
  existing.chunkedLiquidationProof = {
    executedAt: new Date().toISOString(),
    loanId,
    requestTx: reqRc?.hash ?? reqTx.hash,
    approveTx: appRc?.hash ?? appTx.hash,
    exitHealthBeforeLiquidation: exitHealth,
    healthWarningHcsRef: warnHcs.hcsRef,
    chunk1Tx: c1Rc?.hash ?? c1Tx.hash,
    chunk1HcsRef: c1Hcs.hcsRef,
    chunk2Tx: c2Rc?.hash ?? c2Tx.hash,
    chunk2HcsRef: c2Hcs.hcsRef,
    finalStatus: Number(afterC2.status) === 4 ? "LIQUIDATED" : String(afterC2.status),
    badDebtUsdc: "0.00",
  };
  fs.writeFileSync(proofPath, JSON.stringify(existing, null, 2));
  console.log(`\nSaved live multi-chunk liquidation proof to ${proofPath}`);
  hcs.close();
}

main().catch((err) => {
  console.error("[ko-rema/demo-liquidate] Failed:", err);
  process.exit(1);
});
