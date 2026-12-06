/**
 * Pays Ko-Rema per answer over x402 (Hedera exact scheme, HBAR) and prints the answers
 * plus the HashScan link of every payment.
 *
 * The paying account is the HCS-10 client account from .env (HCS10_CLIENT_ACCOUNT_ID /
 * HCS10_CLIENT_PRIVATE_KEY), so this is one agent paying another with no API key.
 *
 * Usage:
 *   npx tsx scripts/pay-korema.ts                 # local agent on http://localhost:4000
 *   npx tsx scripts/pay-korema.ts --live          # https://ko-rema-agent.onrender.com
 *   npx tsx scripts/pay-korema.ts --url http://localhost:4100
 */
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment, decodePaymentResponseHeader } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";
import { requireEnv } from "./hcs10-common.js";

const LIVE_URL = "https://ko-rema-agent.onrender.com";

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function parseKey(raw: string): PrivateKey {
  const k = raw.trim();
  if (k.startsWith("0x")) return PrivateKey.fromStringECDSA(k);
  if (k.startsWith("3030")) return PrivateKey.fromStringDer(k);
  if (k.startsWith("302e")) return PrivateKey.fromStringDer(k);
  return PrivateKey.fromStringED25519(k);
}

function hashscan(txId: string, net: string): string {
  const at = txId.indexOf("@");
  const id = at < 0 ? txId : `${txId.slice(0, at)}-${txId.slice(at + 1).replace(".", "-")}`;
  return `https://hashscan.io/${net}/transaction/${id}`;
}

async function main() {
  const base = (process.argv.includes("--live") ? LIVE_URL : argValue("--url") || "http://localhost:4000").replace(/\/$/, "");
  const accountId = requireEnv("HCS10_CLIENT_ACCOUNT_ID");
  const key = parseKey(requireEnv("HCS10_CLIENT_PRIVATE_KEY"));

  const prices = (await (await fetch(`${base}/x402`)).json()) as {
    network: string;
    payTo: string;
    endpoints: Array<{ url: string; priceHbar: number }>;
  };
  const net = prices.network === "hedera:mainnet" ? "mainnet" : "testnet";
  console.log(`[pay] Ko-Rema at ${base}, pay to ${prices.payTo} on ${prices.network}`);
  for (const e of prices.endpoints) console.log(`[pay]   ${e.url}  ${e.priceHbar} HBAR`);
  console.log(`[pay] paying from ${accountId}\n`);

  const signer = createClientHederaSigner(accountId, key, { network: prices.network as `${string}:${string}` });
  // HBAR is not a default x402 asset, so allow it explicitly with a 1 HBAR per payment cap.
  const client = new x402Client()
    .register("hedera:*", new ExactHederaScheme(signer))
    .setSpendControls({
      allowedAssets: [{ network: prices.network as `${string}:${string}`, asset: "0.0.0", maxAmountPerPayment: "100000000" }],
    });
  const payFetch = wrapFetchWithPayment(fetch, client);

  // Show the unpaid 402 once, so the price negotiation is visible.
  const unpaid = await fetch(`${base}/x402/assess`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ market: "hbarx", collateral: 2000 }),
  });
  const unpaidBody = (await unpaid.json()) as { message?: string; accepts?: Array<{ amount: string; asset: string }> };
  console.log(`[pay] without payment: HTTP ${unpaid.status}, "${unpaidBody.message}" (${unpaidBody.accepts?.[0]?.amount} tinybars of ${unpaidBody.accepts?.[0]?.asset})\n`);

  const calls: Array<{ path: string; body: Record<string, unknown> }> = [
    { path: "/x402/assess", body: { market: "hbarx", collateral: 2000 } },
    { path: "/x402/quote", body: { market: "hbarx", collateral: 2000, usdc: 100 } },
  ];

  const links: string[] = [];
  for (const c of calls) {
    const res = await payFetch(`${base}${c.path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(c.body),
    });
    const body = (await res.json()) as any;
    console.log(`[pay] POST ${c.path} ${JSON.stringify(c.body)} -> HTTP ${res.status}`);
    if (!res.ok) {
      console.log(`[pay]   ${body.error ?? body.message ?? "no answer"}\n`);
      continue;
    }
    const header = res.headers.get("payment-response");
    const receipt = header ? decodePaymentResponseHeader(header) : null;
    const r = body.result;
    if (c.path.endsWith("assess")) {
      console.log(
        `[pay]   ${r.collateralAmount} ${r.market}: oracle $${(r.oraclePriceUsd * r.collateralAmount).toFixed(2)}, real exit $${Number(r.exitQuote?.bestExitUsdc ?? 0).toFixed(2)}, divergence ${r.spotDivergenceBps} bps, manipulation ${r.manipulationFlagged ? "FLAGGED" : "no"}, status ${r.marketStatus}`
      );
    } else {
      console.log(
        `[pay]   ${r.action}: approved ${Number(r.approvedUsdc).toFixed(2)} of ${r.requestedUsdc} USDC, max ${Number(r.maxLoanUsdc).toFixed(2)}, oracle value $${Number(r.oracleValueUsdc).toFixed(2)} vs real exit $${Number(r.collateralValueUsdc).toFixed(2)} (${r.reasonCode})`
      );
    }
    const tx = body.payment?.transaction ?? receipt?.transaction;
    console.log(`[pay]   paid ${body.payment?.amountHbar} HBAR, tx ${tx}`);
    console.log(`[pay]   ${hashscan(tx, net)}\n`);
    links.push(hashscan(tx, net));
  }

  console.log("[pay] payments:");
  for (const l of links) console.log(`  ${l}`);
}

main().catch((err) => {
  console.error("[pay] failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
