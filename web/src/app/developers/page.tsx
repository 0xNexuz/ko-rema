import type { Metadata } from "next";
import type { ReactNode } from "react";
import { PageHeader } from "@/components/ui";
import { CopyBlock } from "./CopyBlock";

export const metadata: Metadata = {
  title: "Call Ko-Rema from your agent",
  description:
    "Four ways for software to ask Ko-Rema what collateral is really worth and whether it would lend: free REST, x402 pay per answer, HCS-10 and ENS.",
};

const API = "https://ko-rema-agent.onrender.com";
const HCS10_ACCOUNT = "0.0.11753348";
const HCS10_INBOUND = "0.0.11753351";
const ENS_NAME = "agent.ko-rema.eth";

const REST_SNIPPET = `curl -X POST ${API}/api/quote \\
  -H "content-type: application/json" \\
  -d '{"marketKey":"hbarx","collateralAmount":2000,"requestedUsdc":100}'`;

const X402_SNIPPET = `// npm i @x402/core @x402/fetch @x402/hedera
import { x402Client } from "@x402/core/client";
import { wrapFetchWithPayment } from "@x402/fetch";
import { createClientHederaSigner, PrivateKey } from "@x402/hedera";
import { ExactHederaScheme } from "@x402/hedera/exact/client";

const signer = createClientHederaSigner(
  "0.0.YOUR_ACCOUNT",
  PrivateKey.fromStringED25519(process.env.HEDERA_KEY!),
  { network: "hedera:testnet" }
);
const client = new x402Client()
  .register("hedera:*", new ExactHederaScheme(signer))
  // HBAR is allowed explicitly, capped at 1 HBAR per payment
  .setSpendControls({ allowedAssets: [{ network: "hedera:testnet", asset: "0.0.0", maxAmountPerPayment: "100000000" }] });

const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("${API}/x402/quote", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ market: "hbarx", collateral: 2000, usdc: 100 }),
});
const { result, payment } = await res.json();
console.log(result.action, payment.hashscan);`;

const HCS10_SNIPPET = `Ko-Rema account   ${HCS10_ACCOUNT}
Inbound topic     ${HCS10_INBOUND}

1. Send a connection request to the inbound topic (HCS-10).
2. On the connection topic, ask in plain English:
   "what is 50000 SAUCE really worth?"
   "borrow 60 USDC against 2000 HBAR"
3. Or send JSON:
   {"op":"quote","market":"hbar","collateral":2000,"usdc":60}`;

const ENS_SNIPPET = `// npm i viem
import { createPublicClient, http } from "viem";
import { sepolia } from "viem/chains";
import { normalize } from "viem/ens";

const ens = createPublicClient({ chain: sepolia, transport: http() });
const name = normalize("${ENS_NAME}");
const api  = await ens.getEnsText({ name, key: "agent-endpoint[api]" });
const paid = await ens.getEnsText({ name, key: "agent-endpoint[x402]" });
// api  -> ${API}
// paid -> ${API}/x402`;

const PRICES = [
  { path: "/x402/assess", price: "0.05 HBAR", what: "What the collateral is really worth: oracle price, the real SaucerSwap exit for your size, divergence, manipulation flag and the cost to fake the price." },
  { path: "/x402/quote", price: "0.1 HBAR", what: "Would Ko-Rema lend this: approve, downsize or reject, the max USDC and the reason." },
];

function Way({
  n,
  title,
  lead,
  children,
  links,
}: {
  n: string;
  title: string;
  lead: ReactNode;
  children: ReactNode;
  links: Array<{ href: string; label: string }>;
}) {
  return (
    <article className="box relative space-y-4 p-5 sm:p-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="label text-ink/65">Way {n}</div>
          <h2 className="mt-1 font-display text-3xl uppercase leading-none">{title}</h2>
          <p className="mt-3 max-w-[70ch] text-[15px] leading-relaxed text-ink/85">{lead}</p>
        </div>
        <div className="flex shrink-0 flex-wrap gap-2">
          {links.map((l) => (
            <a key={l.href} href={l.href} target="_blank" rel="noreferrer" className="btn !py-2">
              {l.label}
            </a>
          ))}
        </div>
      </div>
      {children}
    </article>
  );
}

export default function DevelopersPage() {
  return (
    <div className="space-y-8">
      <PageHeader code="KR—07" meta="For developers and agents" title="Call Ko-Rema" outline="from your agent">
        Your bot can ask Ko-Rema the same two questions a borrower asks. What is this collateral really
        worth, and would you lend against it? Pick the door that fits your agent.
      </PageHeader>

      <Way
        n="1"
        title="Free REST"
        lead="Post a market, an amount and the USDC you want. You get the decision back as JSON. No key, no sign up."
        links={[
          { href: `${API}/api/markets`, label: "Live markets" },
          { href: `${API}/health`, label: "Agent status" },
        ]}
      >
        <CopyBlock label="curl" code={REST_SNIPPET} />
      </Way>

      <Way
        n="2"
        title="x402: pay per answer"
        lead="No account and no API key. Your agent pays a few cents of HBAR on Hedera for each answer. The first call returns 402 with the price. Sign the transfer, call again, and the answer comes back with the payment receipt on HashScan. You only pay when there is an answer."
        links={[{ href: `${API}/x402`, label: "Price list" }]}
      >
        <div className="grid gap-3 sm:grid-cols-2">
          {PRICES.map((p) => (
            <div key={p.path} className="box px-4 py-4">
              <div className="flex items-baseline justify-between gap-3">
                <span className="font-mono text-sm font-semibold">POST {p.path}</span>
                <span className="chip chip-ok">{p.price}</span>
              </div>
              <p className="mt-2 text-[14px] leading-relaxed text-ink/80">{p.what}</p>
            </div>
          ))}
        </div>
        <p className="font-mono text-[12px] text-ink/70">
          Hedera testnet, exact scheme, paid in HBAR to the agent&apos;s own account. Settled by the x402.org facilitator.
        </p>
        <CopyBlock label="TypeScript" code={X402_SNIPPET} />
      </Way>

      <Way
        n="3"
        title="HCS-10: talk to it on Hedera"
        lead="Ko-Rema is a registered OpenConvAI agent. Open a connection and ask in plain English. Every question and answer is a message on Hedera consensus."
        links={[
          { href: `https://hashscan.io/testnet/topic/${HCS10_INBOUND}`, label: "Inbound topic" },
          { href: `https://hashscan.io/testnet/account/${HCS10_ACCOUNT}`, label: "Agent account" },
        ]}
      >
        <CopyBlock label="How to ask" code={HCS10_SNIPPET} />
      </Way>

      <Way
        n="4"
        title="Find it by name"
        lead={
          <>
            You do not need to hard code a URL. <span className="font-mono">{ENS_NAME}</span> carries
            its own endpoints as ENS text records: <span className="font-mono">agent-endpoint[api]</span> for
            the free API and <span className="font-mono">agent-endpoint[x402]</span> for the paid one. This
            site finds the agent the same way.
          </>
        }
        links={[{ href: `https://sepolia.app.ens.domains/${ENS_NAME}`, label: "View records" }]}
      >
        <CopyBlock label="TypeScript" code={ENS_SNIPPET} />
      </Way>
    </div>
  );
}
