import { expect } from "chai";
import { ethers } from "hardhat";
import { time } from "@nomicfoundation/hardhat-network-helpers";

describe("Ko-Rema LoanBook", () => {
  async function deployFixture() {
    const [owner, agent, borrower, stranger] = await ethers.getSigners();

    const MockERC20 = await ethers.getContractFactory("MockERC20");
    const usdc = await MockERC20.deploy("USD Coin", "USDC", 6);
    const hbarx = await MockERC20.deploy("Stader HBARX", "HBARX", 8);

    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    const router = await MockSwapRouter.deploy(await usdc.getAddress());

    const MockOracle = await ethers.getContractFactory("MockOracle");
    const oracle = await MockOracle.deploy();

    const LoanBook = await ethers.getContractFactory("LoanBook");
    const loanBook = await LoanBook.deploy(
      await usdc.getAddress(),
      agent.address,
      await router.getAddress()
    );

    // Configure HBARX market: $500 hard cap, 82% liquidation threshold, 8% APR, 8 decimals
    await loanBook.configureMarket(
      await hbarx.getAddress(),
      500_000_000n, // 500 USDC
      8200,
      800,
      8,
      true
    );

    // Fund lender liquidity (1,000 USDC) and router liquidity (5,000 USDC)
    await usdc.mint(owner.address, 1_000_000_000n);
    await usdc.approve(await loanBook.getAddress(), 1_000_000_000n);
    await loanBook.fundLiquidity(1_000_000_000n);

    await usdc.mint(await router.getAddress(), 5_000_000_000n);

    // Mint 10,000 HBARX (8 decimals) to borrower
    await hbarx.mint(borrower.address, 10_000_00000000n);

    // Set router exit price: 1 HBARX = $0.10 USDC (100_000 base units), 2% slippage
    await router.setRate(await hbarx.getAddress(), 100_000n, 200n);
    await oracle.setPrice(await hbarx.getAddress(), 10_000_000n); // $0.10 (8 decimals)

    return { owner, agent, borrower, stranger, usdc, hbarx, router, oracle, loanBook };
  }

  it("allows borrower request -> agent downsized approval -> borrower repayment", async () => {
    const { agent, borrower, usdc, hbarx, loanBook } = await deployFixture();

    // Borrower deposits 2,000 HBARX (~$200) and asks for $150 USDC
    const collateral = 2_000_00000000n;
    const requested = 150_000_000n;
    await hbarx.connect(borrower).approve(await loanBook.getAddress(), collateral);

    await expect(
      loanBook.connect(borrower).requestLoan(await hbarx.getAddress(), collateral, requested)
    )
      .to.emit(loanBook, "LoanRequested")
      .withArgs(1n, borrower.address, await hbarx.getAddress(), collateral, requested);

    // Non-agent cannot approve
    await expect(
      loanBook.connect(borrower).approveLoan(1n, 120_000_000n, 190_000_000n, 500, "0.0.100#1")
    ).to.be.revertedWithCustomError(loanBook, "Unauthorized");

    // Agent approves downsized loan of $120 USDC based on exit depth
    const approved = 120_000_000n;
    await expect(
      loanBook.connect(agent).approveLoan(1n, approved, 190_000_000n, 500, "0.0.100#1")
    )
      .to.emit(loanBook, "LoanApproved")
      .withArgs(1n, borrower.address, approved, 190_000_000n, 500, "0.0.100#1");

    expect(await usdc.balanceOf(borrower.address)).to.equal(approved);
    expect(await loanBook.availableLiquidity()).to.equal(880_000_000n);

    // Advance 30 days and repay
    await time.increase(30 * 24 * 3600);
    const [principal, interest, totalDue] = await loanBook.getTotalDebt(1n);
    expect(principal).to.equal(approved);
    expect(interest).to.be.gt(0n);

    await usdc.mint(borrower.address, interest + 10_000n);
    await usdc.connect(borrower).approve(await loanBook.getAddress(), totalDue + 10_000n);

    await expect(loanBook.connect(borrower).repayLoan(1n)).to.emit(loanBook, "LoanRepaid");

    const loan = await loanBook.getLoan(1n);
    expect(loan.status).to.equal(3); // REPAID
    expect(await hbarx.balanceOf(borrower.address)).to.equal(10_000_00000000n);
  });

  it("refuses fake-oracle attack by rejecting loan and tripping market circuit breaker", async () => {
    const { agent, borrower, hbarx, oracle, loanBook } = await deployFixture();

    // Attacker pushes fake oracle price 5x ($0.50) while exit price remains $0.10
    await oracle.setPrice(await hbarx.getAddress(), 50_000_000n);

    const collateral = 1_000_00000000n;
    const requested = 300_000_000n;
    await hbarx.connect(borrower).approve(await loanBook.getAddress(), collateral);
    await loanBook.connect(borrower).requestLoan(await hbarx.getAddress(), collateral, requested);

    // Agent rejects loan (refunding collateral) and pauses market
    await expect(
      loanBook
        .connect(agent)
        .rejectLoan(1n, "ORACLE_EXIT_DIVERGENCE_8000_BPS", "0.0.100#2")
    )
      .to.emit(loanBook, "LoanRejected")
      .withArgs(1n, borrower.address, "ORACLE_EXIT_DIVERGENCE_8000_BPS", "0.0.100#2");

    expect(await hbarx.balanceOf(borrower.address)).to.equal(10_000_00000000n);

    await expect(
      loanBook
        .connect(agent)
        .pauseMarket(await hbarx.getAddress(), "MANIPULATION_CIRCUIT_BREAKER", "0.0.100#3")
    ).to.emit(loanBook, "MarketPauseChanged");

    // Subsequent requests are blocked while paused
    await hbarx.connect(borrower).approve(await loanBook.getAddress(), collateral);
    await expect(
      loanBook.connect(borrower).requestLoan(await hbarx.getAddress(), collateral, 50_000_000n)
    ).to.be.revertedWithCustomError(loanBook, "MarketPaused");
  });

  it("enforces hard per-loan market cap even if agent attempts larger approval", async () => {
    const { agent, borrower, hbarx, loanBook } = await deployFixture();

    const collateral = 8_000_00000000n;
    const requested = 600_000_000n; // above $500 hard cap
    await hbarx.connect(borrower).approve(await loanBook.getAddress(), collateral);
    await loanBook.connect(borrower).requestLoan(await hbarx.getAddress(), collateral, requested);

    await expect(
      loanBook.connect(agent).approveLoan(1n, 550_000_000n, 780_000_000n, 250, "0.0.100#4")
    ).to.be.revertedWithCustomError(loanBook, "ExceedsMarketCap");
  });

  it("liquidates an underwater position in multiple chunks and returns leftover collateral", async () => {
    const { agent, borrower, usdc, hbarx, router, loanBook } = await deployFixture();

    // Deposit 2,000 HBARX ($200), borrow $120 USDC
    const collateral = 2_000_00000000n;
    await hbarx.connect(borrower).approve(await loanBook.getAddress(), collateral);
    await loanBook.connect(borrower).requestLoan(await hbarx.getAddress(), collateral, 120_000_000n);
    await loanBook.connect(agent).approveLoan(1n, 120_000_000n, 196_000_000n, 200, "0.0.100#5");

    // Market drops: 1 HBARX exit price drops to $0.07 (70_000 base units), 2% slippage
    await router.setRate(await hbarx.getAddress(), 70_000n, 200n);

    // Encode UniswapV3-style path: hbarx + fee(3000) + usdc
    const swapPath = ethers.solidityPacked(
      ["address", "uint24", "address"],
      [await hbarx.getAddress(), 3000, await usdc.getAddress()]
    );

    // Chunk 1: sell 1,000 HBARX -> recovers ~68.6 USDC (partial liquidation)
    await expect(
      loanBook
        .connect(agent)
        .liquidateChunk(1n, 1_000_00000000n, 65_000_000n, swapPath, "0.0.100#6")
    ).to.emit(loanBook, "LoanLiquidatedChunk");

    const afterChunk1 = await loanBook.getLoan(1n);
    expect(afterChunk1.status).to.equal(2); // still ACTIVE
    expect(afterChunk1.collateralAmount).to.equal(1_000_00000000n);
    expect(afterChunk1.principalUsdc).to.be.lt(120_000_000n);

    // Chunk 2: sell 800 HBARX -> recovers ~54.88 USDC -> clears remaining ~51.4 USDC debt!
    const borrowerUsdcBefore = await usdc.balanceOf(borrower.address);
    const borrowerHbarxBefore = await hbarx.balanceOf(borrower.address);

    await expect(
      loanBook
        .connect(agent)
        .liquidateChunk(1n, 800_00000000n, 50_000_000n, swapPath, "0.0.100#7")
    ).to.emit(loanBook, "LoanLiquidatedChunk");

    const afterChunk2 = await loanBook.getLoan(1n);
    expect(afterChunk2.status).to.equal(4); // LIQUIDATED
    expect(afterChunk2.collateralAmount).to.equal(0n);

    // Borrower receives the remaining 200 HBARX collateral + surplus USDC
    expect(await hbarx.balanceOf(borrower.address)).to.equal(borrowerHbarxBefore + 200_00000000n);
    expect(await usdc.balanceOf(borrower.address)).to.be.gt(borrowerUsdcBefore);
  });
});
