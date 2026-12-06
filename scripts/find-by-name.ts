import { ethers } from "ethers";

/**
 * An outside agent that knows ONE thing: the name agent.ko-rema.eth.
 * Everything else (where the agent's API is, how to pay it, which address signs its actions,
 * where its decisions are logged, its ERC-8004 registration) is discovered from ENS through the
 * ENSv2 UniversalResolver, then the agent is asked a question.
 *
 * Usage: npx tsx scripts/find-by-name.ts [name] [market] [collateral]
 */
const NAME = process.argv[2] || "agent.ko-rema.eth";
const MARKET = process.argv[3] || "sauce";
const COLLATERAL = Number(process.argv[4] || 50_000);
const UR = "0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe";
const RPCS = ["https://ethereum-sepolia-rpc.publicnode.com", "https://sepolia.drpc.org"];

const iface = new ethers.Interface([
  "function text(bytes32,string) view returns (string)",
  "function addr(bytes32) view returns (address)",
]);

async function main() {
  const provider = new ethers.FallbackProvider(
    RPCS.map((u, i) => ({ provider: new ethers.JsonRpcProvider(u, 11155111, { staticNetwork: true }), priority: i + 1, weight: 1 })),
    11155111,
    { quorum: 1 }
  );
  const ur = new ethers.Contract(UR, ["function resolve(bytes,bytes) view returns (bytes,address)"], provider);
  const node = ethers.namehash(NAME);
  const dns = ethers.dnsEncode(NAME);
  const text = async (key: string) => {
    const [raw] = await ur.resolve(dns, iface.encodeFunctionData("text", [node, key]));
    return String(iface.decodeFunctionResult("text", raw)[0]);
  };
  const [rawAddr] = await ur.resolve(dns, iface.encodeFunctionData("addr", [node]));
  const signer = String(iface.decodeFunctionResult("addr", rawAddr)[0]);

  const [api, x402, web, proof, model] = await Promise.all([
    text("agent-endpoint[api]"),
    text("agent-endpoint[x402]"),
    text("agent-endpoint[web]"),
    text("ko-rema.proof"),
    text("strategyModel"),
  ]);
  console.log(`Resolved ${NAME} through the ENSv2 UniversalResolver:`);
  console.log(`  signs its actions with   ${signer}`);
  console.log(`  API                      ${api}`);
  console.log(`  pay per answer (x402)    ${x402}`);
  console.log(`  web                      ${web}`);
  console.log(`  decisions logged at      ${proof}`);
  console.log(`  model                    ${model}`);
  if (!api) throw new Error("No agent-endpoint[api] record");

  console.log(`\nAsking it: what is ${COLLATERAL} ${MARKET.toUpperCase()} really worth, and can I borrow against it?`);
  const res = await fetch(`${api.replace(/\/+$/, "")}/api/quote`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ marketKey: MARKET, collateralAmount: COLLATERAL, requestedUsdc: 100 }),
  });
  const { decision } = (await res.json()) as { decision: Record<string, any> };
  console.log(`  exchange value      $${Number(decision.oracleValueUsdc).toFixed(2)}`);
  console.log(`  real SaucerSwap exit $${Number(decision.exitQuote?.bestExitUsdc).toFixed(2)}`);
  if (decision.attackCostUsdc) console.log(`  cost to fake price  $${Math.round(decision.attackCostUsdc).toLocaleString("en-US")}`);
  console.log(`  verdict             ${decision.action} ${Number(decision.approvedUsdc).toFixed(2)} USDC (${decision.reasonCode})`);
  console.log(`  why                 ${decision.explanation}`);
}

main().catch((err) => {
  console.error("find-by-name failed:", err?.message ?? err);
  process.exit(1);
});
