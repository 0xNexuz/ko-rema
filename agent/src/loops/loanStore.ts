import { ethers } from "ethers";
import { EnrichedPosition, LOAN_BOOK_ABI, LoanStatus, MarketKey } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";

export interface OnChainLoan {
  loanId: number;
  borrower: string;
  marketKey: MarketKey;
  collateralToken: string;
  collateralSymbol: string;
  collateralAmount: number;
  requestedUsdc: number;
  principalUsdc: number;
  accruedInterestUsdc: number;
  totalDebtUsdc: number;
  exitValueAtOpenUsdc: number;
  haircutBpsAtOpen: number;
  status: LoanStatus;
  hcsRef: string;
  openedAt: number;
}

const STATUS_MAP: LoanStatus[] = [
  "NONE",
  "PENDING",
  "ACTIVE",
  "REPAID",
  "LIQUIDATED",
  "REJECTED",
];

/**
 * Real On-Chain LoanBook State Store.
 * Reads directly from deployed LoanBook.sol on Hedera HSCS and executes agent-signed
 * transactions via the agent ECDSA key. Contains zero hardcoded or seeded demo loans.
 */
export class LoanStore {
  private readonly provider: ethers.JsonRpcProvider | null;
  private readonly signer: ethers.Wallet | null;
  private readonly contract: ethers.Contract | null;

  constructor(private readonly config: AgentConfig) {
    if (
      config.loanBookAddress &&
      config.loanBookAddress !== ethers.ZeroAddress &&
      config.hederaRpcUrl
    ) {
      const net = ethers.Network.from(config.hederaNetwork === "mainnet" ? 295 : 296);
      this.provider = new ethers.JsonRpcProvider(config.hederaRpcUrl, net, {
        staticNetwork: net,
      });
      if (
        config.hederaPrivateKey &&
        config.hederaPrivateKey.startsWith("0x") &&
        config.hederaPrivateKey.length === 66
      ) {
        this.signer = new ethers.Wallet(config.hederaPrivateKey, this.provider);
        this.contract = new ethers.Contract(config.loanBookAddress, LOAN_BOOK_ABI, this.signer);
      } else {
        this.signer = null;
        this.contract = new ethers.Contract(config.loanBookAddress, LOAN_BOOK_ABI, this.provider);
      }
    } else {
      this.provider = null;
      this.signer = null;
      this.contract = null;
    }
  }

  isReadable(): boolean {
    return this.contract !== null;
  }

  /** On-chain pause flag from LoanBook.markets(token). Null if the contract cannot be read. */
  async fetchMarketPaused(collateralToken: string): Promise<boolean | null> {
    if (!this.contract) return null;
    try {
      const m = await this.contract.markets(collateralToken);
      return Boolean(m.paused ?? m[1]);
    } catch {
      return null;
    }
  }

  isWritable(): boolean {
    return this.contract !== null && this.signer !== null;
  }

  requireWritableContract(): ethers.Contract {
    if (!this.contract || !this.signer) {
      throw new Error(
        "LoanBook contract signer not configured. Set LOANBOOK_ADDRESS and HEDERA_PRIVATE_KEY in .env."
      );
    }
    return this.contract;
  }

  private resolveMarketKey(tokenAddr: string): MarketKey {
    const lower = tokenAddr.toLowerCase();
    if (lower === this.config.markets.hbar.tokenAddress.toLowerCase()) return "hbar";
    if (lower === this.config.markets.sauce.tokenAddress.toLowerCase()) return "sauce";
    return "hbarx";
  }

  async fetchAllLoans(borrower?: string): Promise<OnChainLoan[]> {
    if (!this.contract) {
      throw new Error(
        "LoanBook contract address is not configured. Deploy LoanBook.sol and set LOANBOOK_ADDRESS in .env."
      );
    }

    const nextId = Number(await this.contract.nextLoanId());
    const loans: OnChainLoan[] = [];

    for (let id = 1; id < nextId; id++) {
      const raw = await this.contract.getLoan(id);
      const status = STATUS_MAP[Number(raw.status)] ?? "NONE";
      if (status === "NONE") continue;
      if (borrower && String(raw.borrower).toLowerCase() !== borrower.toLowerCase()) continue;

      const marketKey = this.resolveMarketKey(String(raw.collateralToken));
      const marketDef = this.config.markets[marketKey];

      let principalUsdc = Number(ethers.formatUnits(raw.principalUsdc, 6));
      let accruedInterestUsdc = 0;
      let totalDebtUsdc = principalUsdc;

      if (status === "ACTIVE") {
        const [p, i, t] = await this.contract.getTotalDebt(id);
        principalUsdc = Number(ethers.formatUnits(p, 6));
        accruedInterestUsdc = Number(ethers.formatUnits(i, 6));
        totalDebtUsdc = Number(ethers.formatUnits(t, 6));
      }

      loans.push({
        loanId: id,
        borrower: String(raw.borrower),
        marketKey,
        collateralToken: String(raw.collateralToken),
        collateralSymbol: marketDef.symbol,
        collateralAmount: Number(ethers.formatUnits(raw.collateralAmount, marketDef.decimals)),
        requestedUsdc: Number(ethers.formatUnits(raw.requestedUsdc, 6)),
        principalUsdc,
        accruedInterestUsdc,
        totalDebtUsdc,
        exitValueAtOpenUsdc: Number(ethers.formatUnits(raw.exitValueAtOpenUsdc, 6)),
        haircutBpsAtOpen: Number(raw.haircutBpsAtOpen),
        status,
        hcsRef: String(raw.hcsRef),
        openedAt: Number(raw.approvedAt || raw.requestedAt),
      });
    }

    return loans.sort((a, b) => b.loanId - a.loanId);
  }

  async fetchActiveLoans(): Promise<OnChainLoan[]> {
    const all = await this.fetchAllLoans();
    return all.filter((l) => l.status === "ACTIVE");
  }

  async fetchPendingLoans(): Promise<OnChainLoan[]> {
    const all = await this.fetchAllLoans();
    return all.filter((l) => l.status === "PENDING");
  }

  async fetchActiveDebtUsdc(marketKey: MarketKey): Promise<number> {
    if (!this.contract) return 0;
    const active = await this.fetchActiveLoans();
    return active
      .filter((l) => l.marketKey === marketKey)
      .reduce((sum, l) => sum + l.totalDebtUsdc, 0);
  }

  toEnrichedPosition(
    loan: OnChainLoan,
    oracleValueUsdc: number,
    exitValueUsdc: number,
    haircutBps: number,
    liquidationThresholdBps: number
  ): EnrichedPosition {
    const exitHealth =
      loan.totalDebtUsdc > 0
        ? Math.round(
            ((exitValueUsdc * (liquidationThresholdBps / 10_000)) / loan.totalDebtUsdc) * 1000
          ) / 1000
        : 999;
    const oracleHealth =
      loan.totalDebtUsdc > 0
        ? Math.round(
            ((oracleValueUsdc * (liquidationThresholdBps / 10_000)) / loan.totalDebtUsdc) * 1000
          ) / 1000
        : 999;

    return {
      loanId: loan.loanId,
      borrower: loan.borrower,
      marketKey: loan.marketKey,
      collateralSymbol: loan.collateralSymbol,
      collateralToken: loan.collateralToken,
      collateralAmount: loan.collateralAmount,
      principalUsdc: loan.principalUsdc,
      accruedInterestUsdc: loan.accruedInterestUsdc,
      totalDebtUsdc: loan.totalDebtUsdc,
      oracleValueUsdc: Math.round(oracleValueUsdc * 100) / 100,
      exitValueUsdc: Math.round(exitValueUsdc * 100) / 100,
      haircutBps,
      exitHealthFactor: exitHealth,
      oracleHealthFactor: oracleHealth,
      status: loan.status,
      hcsRef: loan.hcsRef,
      openedAt: loan.openedAt,
    };
  }
}
