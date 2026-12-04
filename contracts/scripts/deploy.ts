import { ethers, network } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const [deployer] = await ethers.getSigners();
  const isMainnet = network.name === "hederaMainnet";

  console.log(`[ko-rema] Deploying to ${network.name} with deployer ${deployer.address}`);

  const agentAddress = process.env.AGENT_EVM_ADDRESS || deployer.address;

  let usdcAddress = process.env.USDC_EVM_ADDRESS || "";
  let hbarxAddress = process.env.HBARX_EVM_ADDRESS || "";
  let whbarAddress = process.env.WHBAR_EVM_ADDRESS || "";
  let sauceAddress = process.env.SAUCE_EVM_ADDRESS || "";
  let routerAddress = process.env.SAUCERSWAP_V2_ROUTER_ADDRESS || "";
  let mockOracleAddress = "";

  if (isMainnet) {
    // Verified Hedera Mainnet entity long-zero addresses
    usdcAddress = usdcAddress || "0x000000000000000000000000000000000006f89a"; // 0.0.456858 (USDC)
    whbarAddress = whbarAddress || "0x0000000000000000000000000000000000163b5a"; // 0.0.1456986 (WHBAR)
    hbarxAddress = hbarxAddress || "0x00000000000000000000000000000000000cba54"; // 0.0.834116 (HBARX)
    sauceAddress = sauceAddress || "0x00000000000000000000000000000000000b2ad5"; // 0.0.731861 (SAUCE)
    routerAddress = routerAddress || "0x00000000000000000000000000000000003c437a"; // 0.0.3949434 (SwapRouter)
  } else {
    // Testnet sandbox: deploy mock tokens, router, and MockOracle (strictly for testnet replay)
    const MockERC20 = await ethers.getContractFactory("MockERC20");
    const mockUsdc = await MockERC20.deploy("Testnet USDC", "tUSDC", 6);
    await mockUsdc.waitForDeployment();
    usdcAddress = await mockUsdc.getAddress();

    const mockHbarx = await MockERC20.deploy("Testnet HBARX", "tHBARX", 8);
    await mockHbarx.waitForDeployment();
    hbarxAddress = await mockHbarx.getAddress();

    const mockWhbar = await MockERC20.deploy("Testnet WHBAR", "tWHBAR", 8);
    await mockWhbar.waitForDeployment();
    whbarAddress = await mockWhbar.getAddress();

    const mockSauce = await MockERC20.deploy("Testnet SAUCE", "tSAUCE", 6);
    await mockSauce.waitForDeployment();
    sauceAddress = await mockSauce.getAddress();

    const MockSwapRouter = await ethers.getContractFactory("MockSwapRouter");
    const mockRouter = await MockSwapRouter.deploy(usdcAddress);
    await mockRouter.waitForDeployment();
    routerAddress = await mockRouter.getAddress();

    const MockOracle = await ethers.getContractFactory("MockOracle");
    const mockOracle = await MockOracle.deploy();
    await mockOracle.waitForDeployment();
    mockOracleAddress = await mockOracle.getAddress();

    // Seed realistic baseline testnet prices (8 decimals)
    await (await mockOracle.setPrice(hbarxAddress, 11_800_000n)).wait();
    await (await mockOracle.setPrice(whbarAddress, 9_600_000n)).wait();
    await (await mockOracle.setPrice(sauceAddress, 1_200_000n)).wait(); // ~$0.012 / SAUCE (250 SAUCE ~= $3)

    await (await mockRouter.setRate(hbarxAddress, 115_000n, 150n)).wait();
    await (await mockRouter.setRate(whbarAddress, 95_000n, 100n)).wait();
    await (await mockRouter.setRate(sauceAddress, 1_200_000n, 200n)).wait();

    // Seed testnet balances for router & deployer
    await (await mockUsdc.mint(routerAddress, 50_000_000_000n)).wait();
    await (await mockUsdc.mint(deployer.address, 5_000_000_000n)).wait();
    await (await mockHbarx.mint(deployer.address, 50_000_00000000n)).wait();
    await (await mockWhbar.mint(deployer.address, 50_000_00000000n)).wait();
    await (await mockSauce.mint(deployer.address, 500_000_000000n)).wait();
  }

  const LoanBook = await ethers.getContractFactory("LoanBook");
  const loanBook = await LoanBook.deploy(usdcAddress, agentAddress, routerAddress);
  await loanBook.waitForDeployment();
  const loanBookAddress = await loanBook.getAddress();

  if (isMainnet) {
    for (const token of [usdcAddress, hbarxAddress, whbarAddress, sauceAddress]) {
      const tx = await loanBook.associateHtsToken(token, { gasLimit: 1_000_000 });
      await tx.wait();
    }
  }

  const capUsdc = isMainnet ? 25_000_000n : 500_000_000n;
  await (await loanBook.configureMarket(hbarxAddress, capUsdc, 8200, 800, 8, true)).wait();
  await (await loanBook.configureMarket(whbarAddress, capUsdc, 8500, 700, 8, true)).wait();
  await (await loanBook.configureMarket(sauceAddress, capUsdc, 7800, 1000, 6, true)).wait();

  const summary = {
    network: network.name,
    deployedAt: new Date().toISOString(),
    deployer: deployer.address,
    agent: agentAddress,
    loanBook: loanBookAddress,
    usdc: usdcAddress,
    hbarx: hbarxAddress,
    whbar: whbarAddress,
    sauce: sauceAddress,
    swapRouter: routerAddress,
    mockOracle: mockOracleAddress || null,
  };

  const outPath = path.resolve(__dirname, `../deployments.${network.name}.json`);
  fs.writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log("[ko-rema] Deployment complete:", summary);
  console.log(`[ko-rema] Saved deployment manifest to ${outPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
