import { ethers } from "hardhat";
import * as fs from "fs";
import * as path from "path";

async function main() {
  const manifestPath = path.resolve(__dirname, "../deployments.hederaTestnet.json");
  if (!fs.existsSync(manifestPath)) {
    throw new Error("deployments.hederaTestnet.json not found. Run deploy:testnet first.");
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    loanBook: string;
    usdc: string;
  };

  const [deployer] = await ethers.getSigners();
  const usdc = await ethers.getContractAt("MockERC20", manifest.usdc, deployer);
  const loanBook = await ethers.getContractAt("LoanBook", manifest.loanBook, deployer);

  const amount = 2_000_000_000n; // 2,000 tUSDC (6 decimals)
  console.log(`[ko-rema] Funding LoanBook (${manifest.loanBook}) with 2,000 tUSDC...`);
  await (await usdc.approve(manifest.loanBook, amount)).wait();
  const tx = await loanBook.fundLiquidity(amount);
  const rc = await tx.wait();
  const avail = await loanBook.availableLiquidity();
  console.log(`[ko-rema] Liquidity funded! tx=${rc?.hash ?? tx.hash}, availableLiquidity=${Number(avail) / 1e6} tUSDC`);
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
