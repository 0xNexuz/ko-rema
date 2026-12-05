import { ethers } from "ethers";
import { ERC20_MINIMAL_ABI, LOAN_BOOK_ABI, MarketKey, MOCK_ORACLE_ABI } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { HcsPublisher } from "../adapters/hcs.js";
import { LoanStore } from "../loops/loanStore.js";

const MINT_ABI = ["function mint(address to, uint256 amount)"];

/** Test collateral a judge receives per faucet call (testnet tokens with no value). */
const FAUCET_AMOUNTS: Record<MarketKey, string> = {
  hbarx: "5000",
  hbar: "10000",
  sauce: "60000",
};
const FAUCET_GAS_HBAR = "5";
const FAUCET_COOLDOWN_MS = 10 * 60_000;
const REPLAY_COOLDOWN_MS = 5 * 60_000;

export class UserFacingError extends Error {}

/** While a replay is being set up, the defense loop leaves SAUCE alone so the underwriting loop meets the attack loan. */
let replaySetupUntil = 0;
export function replaySetupInProgress(): boolean {
  return Date.now() < replaySetupUntil;
}

/**
 * Two testnet-only actions a judge can trigger from the app:
 * - faucet: mint test collateral (and a little testnet HBAR for gas) to their wallet so they can borrow.
 * - replay: re-run the July 11, 2026 Bonzo attack shape live (spike the testnet oracle, request $500
 *   against 250 SAUCE). The running agent then catches it on its own through the normal underwriting loop.
 */
export class DemoActions {
  private readonly faucetLast = new Map<string, number>();
  private replayLast = 0;

  constructor(
    private readonly config: AgentConfig,
    private readonly loanStore: LoanStore,
    private readonly hcs: HcsPublisher
  ) {}

  private signer(): ethers.Wallet {
    if (this.config.hederaNetwork !== "testnet") {
      throw new UserFacingError("This action only exists on testnet.");
    }
    const contract = this.loanStore.requireWritableContract();
    return contract.runner as ethers.Wallet;
  }

  async faucet(address: string, marketKey: MarketKey) {
    if (!ethers.isAddress(address)) throw new UserFacingError("That wallet address doesn't look right.");
    const key = address.toLowerCase();
    const last = this.faucetLast.get(key) ?? 0;
    if (Date.now() - last < FAUCET_COOLDOWN_MS) {
      throw new UserFacingError("This wallet already got test tokens a few minutes ago. Try again in a little while.");
    }
    const signer = this.signer();
    const market = this.config.markets[marketKey];
    const token = new ethers.Contract(market.tokenAddress, MINT_ABI, signer);
    const amount = ethers.parseUnits(FAUCET_AMOUNTS[marketKey], market.decimals);
    const mintTx = await token.mint(address, amount);
    const mintRc = await mintTx.wait();

    let gasTxHash: string | null = null;
    const provider = signer.provider!;
    const balance = await provider.getBalance(address).catch(() => 0n);
    if (balance < ethers.parseEther("2")) {
      const gasTx = await signer.sendTransaction({ to: address, value: ethers.parseEther(FAUCET_GAS_HBAR) });
      const gasRc = await gasTx.wait();
      gasTxHash = gasRc?.hash ?? gasTx.hash;
    }

    this.faucetLast.set(key, Date.now());
    return {
      symbol: market.symbol,
      amount: Number(FAUCET_AMOUNTS[marketKey]),
      tokenAddress: market.tokenAddress,
      mintTxHash: mintRc?.hash ?? mintTx.hash,
      gasHbar: gasTxHash ? Number(FAUCET_GAS_HBAR) : 0,
      gasTxHash,
    };
  }

  async replayAttack() {
    if (Date.now() - this.replayLast < REPLAY_COOLDOWN_MS) {
      throw new UserFacingError("An attack replay just ran. Give it a few minutes, then try again.");
    }
    if (!this.config.mockOracleAddress) throw new UserFacingError("The replay feed is not deployed on this network.");
    const signer = this.signer();
    const sauce = this.config.markets.sauce;
    const loanBook = new ethers.Contract(this.config.loanBookAddress, LOAN_BOOK_ABI, signer);

    const m = await loanBook.markets(sauce.tokenAddress);
    if (Boolean(m.paused ?? m[1])) {
      throw new UserFacingError(
        "SAUCE is still paused from the last replay. The agent reopens it once the prices agree again (a few minutes)."
      );
    }
    this.replayLast = Date.now();
    replaySetupUntil = Date.now() + 45_000;

    try {
    // 1. The attacker gets 250 SAUCE ready (worth about $2 on SaucerSwap).
    const collateralRaw = ethers.parseUnits("250", sauce.decimals);
    const mint = new ethers.Contract(sauce.tokenAddress, MINT_ABI, signer);
    await (await mint.mint(await signer.getAddress(), collateralRaw)).wait();
    const erc20 = new ethers.Contract(sauce.tokenAddress, ERC20_MINIMAL_ABI, signer);
    await (await erc20.approve(this.config.loanBookAddress, collateralRaw)).wait();

    // 2. The attacker pushes a manipulated price into the on-chain feed, then immediately asks for $500.
    const oracle = new ethers.Contract(this.config.mockOracleAddress, MOCK_ORACLE_ABI, signer);
    const spikeTx = await oracle.setPrice(sauce.tokenAddress, 10n ** 30n);
    const spikeRc = await spikeTx.wait();
    const reqTx = await loanBook.requestLoan(sauce.tokenAddress, collateralRaw, ethers.parseUnits("500", 6));
    const reqRc = await reqTx.wait();
    const loanId = Number(await loanBook.nextLoanId()) - 1;

    if (this.config.agentHcsTopicId) {
      await this.hcs
        .publish(this.config.agentHcsTopicId, {
          protocol: "ko-rema",
          version: "1.0",
          eventType: "ATTACK_REPLAY_STARTED",
          market: sauce.symbol,
          ensName: sauce.ensName,
          timestamp: new Date().toISOString(),
          loanId,
          payload: {
            oracleSpikeTx: spikeRc?.hash ?? spikeTx.hash,
            requestLoanTx: reqRc?.hash ?? reqTx.hash,
            collateral: "250 SAUCE",
            requestedUsdc: 500,
          },
          rationale:
            "Attack replay started from the app: testnet oracle pushed to an absurd SAUCE price, then 250 SAUCE offered for a $500 loan. The agent has not seen it yet.",
        })
        .catch(() => undefined);
    }

    return {
      loanId,
      oracleSpikeTxHash: spikeRc?.hash ?? spikeTx.hash,
      requestLoanTxHash: reqRc?.hash ?? reqTx.hash,
    };
    } finally {
      replaySetupUntil = Date.now() + 15_000; // give the underwriting loop (5s poll) first look
    }
  }
}
