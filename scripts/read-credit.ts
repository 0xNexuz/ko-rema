import { ethers } from "ethers";

/**
 * Any lender, not only Ko-Rema, can read a borrower's credit by name.
 * Ko-Rema writes each borrower's loan history to <label>.borrowers.ko-rema.eth after every loan
 * (label = first 10 hex characters of the wallet address). This script needs no key: it reads
 * those public ENSv2 records through the UniversalResolver on Sepolia, then shows how an example
 * outside lender could change its own offer from them.
 *
 * Usage: npx tsx scripts/read-credit.ts [walletAddress]
 */
const WALLET = process.argv[2] || "0x870083A9A378B6CeB6d9e2edD4d6B8d472f8094D";
const UR = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"];
const iface = new ethers.Interface(["function text(bytes32,string) view returns (string)"]);

// An example outside lender's own rule. Ko-Rema uses its own numbers; any lender can pick theirs.
const EXAMPLE_BASE_LTV = 50;
const EXAMPLE_ADJUST: Record<string, number> = { strong: 5, good: 2, new: 0, impaired: -20 };

async function main() {
  const hex = WALLET.trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{40}$/.test(hex)) throw new Error(`Not a wallet address: ${WALLET}`);
  const name = `${hex.slice(0, 10)}.borrowers.ko-rema.eth`;

  const provider = new ethers.FallbackProvider(
    RPCS.map((u, i) => ({ provider: new ethers.JsonRpcProvider(u, 11155111, { staticNetwork: true }), priority: i + 1, weight: 1 })),
    11155111,
    { quorum: 1 }
  );
  const ur = new ethers.Contract(UR, ["function resolve(bytes,bytes) view returns (bytes,address)"], provider);
  const node = ethers.namehash(name);
  const dns = ethers.dnsEncode(name);
  const text = async (key: string) => {
    try {
      const [raw] = await ur.resolve(dns, iface.encodeFunctionData("text", [node, key]));
      return String(iface.decodeFunctionResult("text", raw)[0]);
    } catch {
      return "";
    }
  };

  const [tier, repaid, liquidated, recent, lastLoan, updatedAt] = await Promise.all([
    text("ko-rema.creditTier"),
    text("ko-rema.loansRepaid"),
    text("ko-rema.loansLiquidated"),
    text("ko-rema.recentOutcomes"),
    text("ko-rema.lastLoan"),
    text("ko-rema.updatedAt"),
  ]);

  console.log(`Credit name for ${WALLET}:`);
  console.log(`  ${name}   (https://sepolia.app.ens.domains/${name})`);
  if (!tier) {
    console.log("  No credit history yet. Every wallet starts as \"new\".");
    return;
  }
  console.log(`  credit tier       ${tier}`);
  console.log(`  loans repaid      ${repaid || "0"}`);
  console.log(`  loans liquidated  ${liquidated || "0"}`);
  if (recent) console.log(`  last outcomes     ${recent}   (R = repaid, L = liquidated)`);
  if (lastLoan) console.log(`  last loan         ${lastLoan}`);
  if (updatedAt) console.log(`  updated           ${updatedAt}`);

  const adjust = EXAMPLE_ADJUST[tier] ?? 0;
  console.log(`\nAn example outside lender, reading only this name:`);
  console.log(`  base loan to value ${EXAMPLE_BASE_LTV}%, ${adjust >= 0 ? "+" : ""}${adjust}% for "${tier}" credit`);
  console.log(`  offers this borrower up to ${EXAMPLE_BASE_LTV + adjust}% loan to value`);
}

main().catch((err) => {
  console.error("read-credit failed:", err?.message ?? err);
  process.exit(1);
});
