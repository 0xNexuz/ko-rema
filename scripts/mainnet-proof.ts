import * as fs from "fs";
import * as path from "path";
import { ethers } from "ethers";
import {
  AccountId,
  Client,
  Hbar,
  PrivateKey,
  TokenAssociateTransaction,
  TransferTransaction,
} from "@hashgraph/sdk";
import { HEDERA_MAINNET_CONTRACTS as C, LOAN_BOOK_ABI, QUOTER_V2_ABI } from "@ko-rema/shared";

/**
 * Hedera MAINNET proof run, small money, the agent's own code.
 *
 *  1. agent account (created by the owner's HBAR transfer) gets associated with USDC
 *  2. the agent swaps HBAR -> USDC through the real SaucerSwap V2 router
 *  3. LoanBook deployed on mainnet with real USDC, WHBAR market, real SaucerSwap router
 *  4. pool funded with USDC
 *  5. a fresh borrower wallet wraps HBAR -> WHBAR and requests a loan
 *  6. the agent underwrites it with UnderwritingLoop (independent oracle + real QuoterV2), HCS first
 *  7. the defense loop (AI decides) runs on the open loan; any sale goes through real SaucerSwap
 *
 * Each phase is recorded in contracts/deployments.hederaMainnet.json and skipped on rerun.
 * Usage: cd agent && npx tsx ../scripts/mainnet-proof.ts [--phase N] [--opening-health 1.12]
 */
const STATE_PATH = path.resolve(process.cwd(), "../contracts/deployments.hederaMainnet.json");
const RPC = "https://mainnet.hashio.io/api";
const MIRROR = "https://mainnet-public.mirrornode.hedera.com/api/v1";
const QUOTE_RPC = ["https://hedera.linkpool.pro", "https://295.rpc.thirdweb.com"];
const WHBAR_HELPER = "0x0000000000000000000000000000000000163b59"; // 0.0.1456985 WHBAR contract (deposit/withdraw)
const SWAP_HBAR = Number(process.env.PROOF_SWAP_HBAR || 55);
const POOL_USDC = Number(process.env.PROOF_POOL_USDC || 2.4);
const BORROWER_HBAR = Number(process.env.PROOF_BORROWER_HBAR || 42);
const COLLATERAL_WHBAR = Number(process.env.PROOF_COLLATERAL_WHBAR || 32);

type State = Record<string, any>;
const state: State = fs.existsSync(STATE_PATH) ? JSON.parse(fs.readFileSync(STATE_PATH, "utf8")) : { network: "hedera-mainnet", txs: {} };
const save = () => fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
const hashscan = (h: string) => `https://hashscan.io/mainnet/transaction/${h}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i > -1 ? process.argv[i + 1] : undefined;
};

async function mirrorAccount(evm: string): Promise<{ account: string; balance: number } | null> {
  const r = await fetch(`${MIRROR}/accounts/${evm}`);
  if (!r.ok) return null;
  const j = (await r.json()) as { account?: string; balance?: { balance: number } };
  return j.account ? { account: j.account, balance: (j.balance?.balance ?? 0) / 1e8 } : null;
}

async function sdkClient(accountId: string, key: string): Promise<Client> {
  const client = Client.forMainnet();
  client.setOperator(AccountId.fromString(accountId), PrivateKey.fromStringECDSA(key.replace(/^0x/, "")));
  return client;
}

async function associate(accountId: string, key: string, tokens: string[], label: string) {
  const client = await sdkClient(accountId, key);
  try {
    const tx = await new TokenAssociateTransaction().setAccountId(accountId).setTokenIds(tokens).execute(client);
    const rc = await tx.getReceipt(client);
    console.log(`[proof] ${label}: ${rc.status.toString()} ${tx.transactionId.toString()}`);
    return tx.transactionId.toString();
  } catch (err: any) {
    if (/TOKEN_ALREADY_ASSOCIATED/.test(String(err?.message ?? err))) {
      console.log(`[proof] ${label}: already associated`);
      return "already";
    }
    throw err;
  } finally {
    client.close();
  }
}

async function quoteUsdcOut(hbar: number): Promise<bigint> {
  const iface = new ethers.Interface(QUOTER_V2_ABI);
  const pathHex = ethers.solidityPacked(["address", "uint24", "address"], [C.whbarAddress, 1500, C.usdcAddress]);
  const data = iface.encodeFunctionData("quoteExactInput", [pathHex, BigInt(Math.round(hbar * 1e8))]);
  for (const url of QUOTE_RPC) {
    const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_call", params: [{ to: C.saucerSwapV2QuoterAddress, data }, "latest"] }) });
    const j = (await r.json()) as { result?: string };
    if (j.result && j.result.length > 2) return BigInt(iface.decodeFunctionResult("quoteExactInput", j.result)[0]);
  }
  throw new Error("No QuoterV2 answer");
}

async function main() {
  const agentKey = process.env.HEDERA_PRIVATE_KEY_MAINNET || "";
  if (!agentKey) throw new Error("Set HEDERA_PRIVATE_KEY_MAINNET (the agent's ECDSA key) in the environment");
  const provider = new ethers.JsonRpcProvider(RPC, 295, { staticNetwork: true });
  const agent = new ethers.Wallet(agentKey, provider);
  const only = arg("--phase");
  const run = (n: number) => !only || only === String(n);

  // ---- 1. agent account ----
  const acct = await mirrorAccount(agent.address);
  if (!acct) throw new Error(`No mainnet account yet for ${agent.address}. Send HBAR to it first.`);
  state.agent = { evm: agent.address, account: acct.account };
  console.log(`[proof] agent ${acct.account} (${agent.address}) has ${acct.balance} HBAR`);
  if (run(1) && !state.txs.agentAssociate) {
    state.txs.agentAssociate = await associate(acct.account, agentKey, [C.usdcTokenId, C.whbarTokenId], "agent associates USDC + WHBAR");
    save();
  }

  const usdc = new ethers.Contract(C.usdcAddress, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function allowance(address,address) view returns (uint256)"], agent);

  // ---- 2. swap HBAR -> USDC on SaucerSwap ----
  if (run(2) && !state.txs.swapHbarToUsdc) {
    const router = new ethers.Contract(
      C.saucerSwapV2RouterAddress,
      [
        "function multicall(bytes[] data) payable returns (bytes[] results)",
        "function exactInput((bytes path,address recipient,uint256 deadline,uint256 amountIn,uint256 amountOutMinimum) params) payable returns (uint256 amountOut)",
        "function refundETH() payable",
      ],
      agent
    );
    const quoted = await quoteUsdcOut(SWAP_HBAR);
    const minOut = (quoted * 97n) / 100n;
    const pathHex = ethers.solidityPacked(["address", "uint24", "address"], [C.whbarAddress, 1500, C.usdcAddress]);
    const params = { path: pathHex, recipient: agent.address, deadline: Math.floor(Date.now() / 1000) + 600, amountIn: BigInt(SWAP_HBAR * 1e8), amountOutMinimum: minOut };
    const calls = [router.interface.encodeFunctionData("exactInput", [params]), router.interface.encodeFunctionData("refundETH", [])];
    const value = ethers.parseEther(String(SWAP_HBAR)); // weibars on the relay = tinybars x 1e10
    console.log(`[proof] swapping ${SWAP_HBAR} HBAR for >= ${Number(minOut) / 1e6} USDC (quote ${Number(quoted) / 1e6})`);
    await router.multicall.staticCall(calls, { value, gasLimit: 1_500_000 });
    const tx = await router.multicall(calls, { value, gasLimit: 1_500_000 });
    const rc = await tx.wait();
    state.txs.swapHbarToUsdc = rc!.hash;
    state.swap = { hbarIn: SWAP_HBAR, quotedUsdc: Number(quoted) / 1e6, usdcBalanceAfter: Number(await usdc.balanceOf(agent.address)) / 1e6 };
    save();
    console.log(`[proof] swap ${hashscan(rc!.hash)} -> agent USDC ${state.swap.usdcBalanceAfter}`);
  }

  // ---- 3. deploy LoanBook on mainnet ----
  const artifact = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "../contracts/artifacts/contracts/LoanBook.sol/LoanBook.json"), "utf8"));
  if (run(3) && !state.loanBook) {
    const factory = new ethers.ContractFactory(artifact.abi, artifact.bytecode, agent);
    const deployTx = await factory.getDeployTransaction(C.usdcAddress, agent.address, C.saucerSwapV2RouterAddress);
    const gas = await provider.estimateGas({ ...deployTx, from: agent.address });
    const c = await factory.deploy(C.usdcAddress, agent.address, C.saucerSwapV2RouterAddress, { gasLimit: (gas * 12n) / 10n });
    await c.waitForDeployment();
    state.loanBook = await c.getAddress();
    state.txs.deployLoanBook = c.deploymentTransaction()!.hash;
    save();
    console.log(`[proof] LoanBook ${state.loanBook} ${hashscan(state.txs.deployLoanBook)}`);
  }
  const lb = () => new ethers.Contract(state.loanBook, LOAN_BOOK_ABI, agent);
  if (run(3) && state.loanBook && !state.txs.associateUsdc) {
    const loanBook = lb();
    state.txs.associateUsdc = (await (await loanBook.associateHtsToken(C.usdcAddress, { gasLimit: 900_000 })).wait())!.hash;
    state.txs.associateWhbar = (await (await loanBook.associateHtsToken(C.whbarAddress, { gasLimit: 900_000 })).wait())!.hash;
    state.txs.configureMarket = (await (await loanBook.configureMarket(C.whbarAddress, 25_000_000, 8500, 700, 8, true, { gasLimit: 300_000 })).wait())!.hash;
    save();
    console.log(`[proof] LoanBook associated with USDC + WHBAR; WHBAR market configured`);
  }

  // ---- 4. fund the pool ----
  if (run(4) && !state.txs.fundLiquidity) {
    const loanBook = lb();
    const amount = BigInt(Math.round(POOL_USDC * 1e6));
    if ((await usdc.allowance(agent.address, state.loanBook)) < amount) {
      state.txs.approvePool = (await (await usdc.approve(state.loanBook, amount, { gasLimit: 1_000_000 })).wait())!.hash;
    }
    state.txs.fundLiquidity = (await (await loanBook.fundLiquidity(amount, { gasLimit: 1_500_000 })).wait())!.hash;
    save();
    console.log(`[proof] pool funded with ${POOL_USDC} USDC ${hashscan(state.txs.fundLiquidity)}`);
  }

  // ---- 5. borrower requests a loan ----
  if (run(5) && !state.loanId) {
    const loanBook = lb();
    if (!state.borrower) {
      const w = ethers.Wallet.createRandom();
      state.borrower = { evm: w.address };
      const keyFile = path.resolve(process.cwd(), "../.mainnet-proof-borrower.key");
      fs.writeFileSync(keyFile, w.privateKey); // git ignored? (see .gitignore update) ; never printed
      save();
    }
    const bKey = fs.readFileSync(path.resolve(process.cwd(), "../.mainnet-proof-borrower.key"), "utf8").trim();
    const borrower = new ethers.Wallet(bKey, provider);
    if (!state.txs.fundBorrower) {
      const client = await sdkClient(state.agent.account, agentKey);
      const tx = await new TransferTransaction()
        .addHbarTransfer(state.agent.account, new Hbar(-BORROWER_HBAR))
        .addHbarTransfer(AccountId.fromEvmAddress(0, 0, borrower.address), new Hbar(BORROWER_HBAR))
        .execute(client);
      await tx.getReceipt(client);
      client.close();
      state.txs.fundBorrower = tx.transactionId.toString();
      save();
      await sleep(6000);
    }
    let bAcct = await mirrorAccount(borrower.address);
    for (let i = 0; !bAcct && i < 10; i++) { await sleep(3000); bAcct = await mirrorAccount(borrower.address); }
    if (!bAcct) throw new Error("borrower account not visible yet; rerun");
    state.borrower.account = bAcct.account;
    if (!state.txs.borrowerAssociate) {
      state.txs.borrowerAssociate = await associate(bAcct.account, bKey, [C.whbarTokenId, C.usdcTokenId], "borrower associates WHBAR + USDC");
      save();
    }
    const whbar = new ethers.Contract(C.whbarAddress, ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], borrower);
    const collateral = BigInt(Math.round(COLLATERAL_WHBAR * 1e8));
    if ((await whbar.balanceOf(borrower.address)) < collateral) {
      const helper = new ethers.Contract(WHBAR_HELPER, ["function deposit() payable"], borrower);
      state.txs.wrapHbar = (await (await helper.deposit({ value: ethers.parseEther(String(COLLATERAL_WHBAR)), gasLimit: 200_000 })).wait())!.hash;
      save();
    }
    state.txs.approveCollateral = (await (await whbar.approve(state.loanBook, collateral, { gasLimit: 1_000_000 })).wait())!.hash;
    const asked = BigInt(Math.round(Number(process.env.PROOF_ASK_USDC || 1.5) * 1e6));
    const lbB = new ethers.Contract(state.loanBook, LOAN_BOOK_ABI, borrower);
    const req = await (await lbB.requestLoan(C.whbarAddress, collateral, asked, { gasLimit: 1_500_000 })).wait();
    state.txs.requestLoan = req!.hash;
    state.loanId = Number(await loanBook.nextLoanId()) - 1;
    save();
    console.log(`[proof] borrower ${bAcct.account} requested loan #${state.loanId} ${hashscan(req!.hash)}`);
  }

  // ---- 6 + 7. the agent's own code underwrites and defends ----
  if (run(6) || run(7)) {
    process.env.HEDERA_NETWORK = "mainnet";
    process.env.HEDERA_RPC_URL = RPC;
    process.env.HEDERA_MIRROR_URL = MIRROR;
    process.env.HEDERA_ACCOUNT_ID = state.agent.account;
    process.env.HEDERA_PRIVATE_KEY = agentKey;
    process.env.LOANBOOK_ADDRESS = state.loanBook;
    process.env.WHBAR_EVM_ADDRESS = C.whbarAddress;
    process.env.HBARX_EVM_ADDRESS = C.hbarxAddress;
    process.env.SAUCE_EVM_ADDRESS = C.sauceAddress;
    process.env.MOCK_ORACLE_ADDRESS = "";
    process.env.MIN_LOAN_USDC = "0.5";
    if (arg("--base-ltv")) process.env.BASE_LTV_BPS = String(arg("--base-ltv"));
    const { loadConfig } = await import("../agent/src/config/env.js");
    const { HcsPublisher } = await import("../agent/src/adapters/hcs.js");
    const { MarketDataService } = await import("../agent/src/adapters/marketData.js");
    const { OracleAdapter } = await import("../agent/src/adapters/oracle.js");
    const { SaucerSwapV2Adapter } = await import("../agent/src/adapters/saucerswapV2.js");
    const { SaucerSwapV3Adapter } = await import("../agent/src/adapters/saucerswapV3.js");
    const { AttackCostService } = await import("../agent/src/adapters/attackCost.js");
    const { StrategyAgent } = await import("../agent/src/adapters/strategyAgent.js");
    const { LoanStore } = await import("../agent/src/loops/loanStore.js");
    const { UnderwritingLoop } = await import("../agent/src/loops/underwrite.js");
    const { DefenseLoop } = await import("../agent/src/loops/defense.js");

    const config = loadConfig();
    const hcs = new HcsPublisher("mainnet", state.agent.account, agentKey);
    if (!state.hcsTopic) {
      state.hcsTopic = await hcs.createTopic("Ko-Rema mainnet proof: agent decisions");
      save();
    }
    config.markets.hbar.hcsTopicId = state.hcsTopic;
    config.markets.hbarx.hcsTopicId = state.hcsTopic;
    config.markets.sauce.hcsTopicId = state.hcsTopic;
    config.agentHcsTopicId = state.hcsTopic;
    const openingHealth = Number(arg("--opening-health") || process.env.PROOF_OPENING_HEALTH || 1.25);
    config.risk.minOpeningHealth = openingHealth;
    state.openingHealthUsed = openingHealth;
    state.baseLtvUsed = config.risk.baseLtvBps;

    // ENS writes stay on the Sepolia deployment; the mainnet run does not touch them.
    const ensOff: any = {
      isWritable: () => false,
      readAgentIdentity: async () => { throw new Error("off"); },
      publishAgentIdentity: async () => null,
      publishMarketRecords: async () => null,
      readMarketRecords: async () => { throw new Error("off"); },
      readBorrowerCredit: async () => { throw new Error("off"); },
      recordBorrowerOutcome: async () => null,
    };
    const v2 = new SaucerSwapV2Adapter(C.rpcUrl, C.saucerSwapV2QuoterAddress, 295);
    const v3 = new SaucerSwapV3Adapter(C.saucerSwapV3OrderbookApi);
    const loanStore = new LoanStore(config);
    const marketData = new MarketDataService(config, v2, v3, new OracleAdapter(RPC, "", 295), loanStore, new AttackCostService(v2));
    const strategy = new StrategyAgent(config);

    if (run(6) && !state.txs.underwrite) {
      const loop1 = new UnderwritingLoop(config, marketData, hcs, ensOff, strategy, loanStore);
      const l = await loanStore.fetchAllLoans();
      const loan = l.find((x) => x.loanId === state.loanId)!;
      const res = await loop1.processOnChainLoan({ loanId: loan.loanId, borrower: loan.borrower, marketKey: "hbar", collateralAmount: loan.collateralAmount, requestedUsdc: loan.requestedUsdc });
      state.txs.underwrite = res.onChainTxHash;
      state.underwrite = { action: res.decision.action, approvedUsdc: res.decision.approvedUsdc, oracleSource: res.decision.oraclePriceUsd, exitUsdc: res.decision.exitQuote.bestExitUsdc, reason: res.decision.explanation, hcsRef: res.hcsMessage.hcsRef, model: res.decision.strategy?.modelUsed };
      save();
      console.log(`[proof] agent decided ${res.decision.action} ${res.decision.approvedUsdc} USDC ${hashscan(res.onChainTxHash)} (HCS ${res.hcsMessage.hcsRef})`);
    }

    if (run(7)) {
      const loop2 = new DefenseLoop(config, marketData, hcs, ensOff, loanStore, strategy);
      const report = await loop2.runCycle();
      state.defense = { at: new Date().toISOString(), decisions: report.defenseDecisions, liquidations: report.liquidationsExecuted };
      save();
      console.log(`[proof] defense cycle:`, JSON.stringify(state.defense, null, 1).slice(0, 1500));
    }
    hcs.close();
  }
  // ---- 8. liquidation path integration check (manual, labelled): LoanBook sells a small chunk via real SaucerSwap ----
  if (only === "8" && !state.txs.liquidationCheck) {
    const loanBook = lb();
    const chunk = BigInt(Math.round(Number(process.env.PROOF_CHUNK_WHBAR || 4) * 1e8));
    const quoted = await quoteUsdcOut(Number(chunk) / 1e8);
    const minOut = (quoted * 97n) / 100n;
    const pathHex = ethers.solidityPacked(["address", "uint24", "address"], [C.whbarAddress, 1500, C.usdcAddress]);
    await loanBook.liquidateChunk.staticCall(state.loanId, chunk, minOut, pathHex, `${state.hcsTopic}#manual-check`, { gasLimit: 2_500_000 });
    const rc = await (await loanBook.liquidateChunk(state.loanId, chunk, minOut, pathHex, `${state.hcsTopic}#manual-check`, { gasLimit: 2_500_000 })).wait();
    state.txs.liquidationCheck = rc!.hash;
    state.liquidationCheck = { chunkWhbar: Number(chunk) / 1e8, quotedUsdc: Number(quoted) / 1e6, minOutUsdc: Number(minOut) / 1e6, note: "Manual integration check of the LoanBook -> SaucerSwap liquidation path, not an AI decision." };
    save();
    console.log(`[proof] liquidation path check: sold ${Number(chunk) / 1e8} WHBAR via SaucerSwap ${hashscan(rc!.hash)}`);
  }

  // ---- 9. borrower repays the rest ----
  if (only === "9" && !state.txs.repay) {
    const bKey = fs.readFileSync(path.resolve(process.cwd(), "../.mainnet-proof-borrower.key"), "utf8").trim();
    const borrower = new ethers.Wallet(bKey, provider);
    const lbB = new ethers.Contract(state.loanBook, LOAN_BOOK_ABI, borrower);
    const [, , total] = await lbB.getTotalDebt(state.loanId);
    const bUsdc = new ethers.Contract(C.usdcAddress, ["function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"], borrower);
    const have = BigInt(await bUsdc.balanceOf(borrower.address));
    console.log(`[proof] borrower owes ${Number(total) / 1e6} USDC, holds ${Number(have) / 1e6}`);
    if (have < BigInt(total) + 2000n) {
      // top up the few cents of interest from the agent
      const top = BigInt(total) + 5000n - have;
      const usdcT = new ethers.Contract(C.usdcAddress, ["function transfer(address,uint256) returns (bool)"], agent);
      state.txs.interestTopUp = (await (await usdcT.transfer(borrower.address, top, { gasLimit: 1_000_000 })).wait())!.hash;
    }
    state.txs.approveRepay = (await (await bUsdc.approve(state.loanBook, BigInt(total) + 5000n, { gasLimit: 1_000_000 })).wait())!.hash;
    state.txs.repay = (await (await lbB.repayLoan(state.loanId, { gasLimit: 2_000_000 })).wait())!.hash;
    save();
    console.log(`[proof] loan repaid ${hashscan(state.txs.repay)}`);
  }

  // ---- 10. recover: pool USDC back to the agent, borrower's HBAR and WHBAR back ----
  if (only === "10" && !state.txs.recoverPool) {
    const loanBook = lb();
    const avail = BigInt(await loanBook.availableLiquidity());
    if (avail > 0n) state.txs.recoverPool = (await (await loanBook.withdrawLiquidity(avail, { gasLimit: 1_500_000 })).wait())!.hash;
    save();
    console.log(`[proof] pool liquidity withdrawn: ${Number(avail) / 1e6} USDC`);
  }

  console.log(`[proof] state saved to ${STATE_PATH}`);
}

main().catch((err) => {
  console.error("[proof] failed:", err?.shortMessage ?? err?.message ?? err);
  process.exit(1);
});
