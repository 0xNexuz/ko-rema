"use client";

import { FormEvent, useCallback, useEffect, useState } from "react";
import { ExternalLink, Lock, RefreshCw, Search, ShieldCheck } from "lucide-react";
import { ethers } from "ethers";
import type { AgentEnsIdentity } from "@ko-rema/shared";
import {
  formatEnsUpdatedAt,
  BORROWER_KEYS,
  BorrowerCreditView,
  ENS_ROOT_DOMAIN,
  ERC8004_REGISTRATIONS,
  findEnsResolver,
  POLICY_ENS_NAME,
  POLICY_ROWS,
  resolveAgentFromEnsV2,
  resolveBorrowerCredit,
  resolveEthAddress,
  resolveTextRecords,
} from "@/lib/ensv2";
import { DataBox, Notice, PageHeader } from "@/components/ui";
import { PixelAgent } from "@/components/art/PixelAgent";

const AGENT_NAME = `agent.${ENS_ROOT_DOMAIN}`;
const AGENT_KEYS = ["agent-context", "agent-endpoint[web]", "agent-endpoint[api]", "agent-endpoint[x402]", "description"] as const;

/** Public RPCs drop some reads under load; ask again for just the keys that came back empty. */
async function fillMissing(name: string, records: Record<string, string>, keys: readonly string[]) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const missing = keys.filter((k) => !records[k]);
    if (missing.length === 0) break;
    await new Promise((r) => setTimeout(r, 800 * (attempt + 1)));
    try {
      const again = await resolveTextRecords(name, missing);
      for (const k of missing) if (again[k]) records[k] = again[k];
    } catch {
      /* keep what we have */
    }
  }
  return records;
}

interface AgentView {
  address: string | null;
  records: Record<string, string>;
  identity: AgentEnsIdentity | null;
  verified: Record<string, boolean>;
}

interface PolicyView {
  records: Record<string, string>;
  resolver: string | null;
}

const TIER_COPY: Record<string, { label: string; tone: string; note: string }> = {
  strong: { label: "Strong", tone: "chip-ok", note: "Three or more loans repaid, none liquidated. Gets 3% more loan to value." },
  good: { label: "Good", tone: "chip-ok", note: "At least one loan repaid. Gets 1.5% more loan to value." },
  new: { label: "New", tone: "chip-warn", note: "No repaid loans yet. Standard terms." },
  impaired: { label: "Impaired", tone: "chip-stop", note: "A liquidation in the last three loans. Gets 15% less loan to value." },
};

export default function AgentPage() {
  const [agent, setAgent] = useState<AgentView | null>(null);
  const [policy, setPolicy] = useState<PolicyView | null>(null);
  const [agentFailed, setAgentFailed] = useState(false);
  const [policyFailed, setPolicyFailed] = useState(false);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setAgentFailed(false);
    setPolicyFailed(false);
    const [addr, recs, identity, verify, pol, polResolver] = await Promise.allSettled([
      resolveEthAddress(AGENT_NAME),
      resolveTextRecords(AGENT_NAME, AGENT_KEYS),
      resolveAgentFromEnsV2(AGENT_NAME),
      resolveTextRecords(
        AGENT_NAME,
        ERC8004_REGISTRATIONS.map((r) => r.ensip25Key)
      ),
      resolveTextRecords(POLICY_ENS_NAME, [...POLICY_ROWS.map((r) => r.key), "ko-rema.policy"]),
      findEnsResolver(POLICY_ENS_NAME),
    ]);

    if (recs.status === "fulfilled" || identity.status === "fulfilled") {
      setAgent({
        address: addr.status === "fulfilled" ? addr.value : null,
        records: await fillMissing(AGENT_NAME, recs.status === "fulfilled" ? { ...recs.value } : {}, AGENT_KEYS),
        identity: identity.status === "fulfilled" ? identity.value : null,
        verified:
          verify.status === "fulfilled"
            ? Object.fromEntries(Object.entries(verify.value).map(([k, v]) => [k, v.length > 0]))
            : {},
      });
    } else {
      setAgentFailed(true);
    }

    if (pol.status === "fulfilled" && POLICY_ROWS.some((r) => pol.value[r.key])) {
      const records = await fillMissing(POLICY_ENS_NAME, { ...pol.value }, POLICY_ROWS.map((r) => r.key));
      setPolicy({ records, resolver: polResolver.status === "fulfilled" ? polResolver.value : null });
    } else {
      setPolicyFailed(true);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const webUrl = agent?.records["agent-endpoint[web]"];
  const apiUrl = agent?.records["agent-endpoint[api]"];

  return (
    <div className="space-y-8">
      <PageHeader
        code="KR—06"
        meta="Read by name from ENSv2"
        title="The agent and"
        outline="its rulebook"
        action={
          <button onClick={load} className="btn btn-ghost shrink-0 !px-3 !py-2">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        }
      >
        Everything on this page is read in your browser from ENS on Sepolia, by name. Nothing comes
        from our server. The agent publishes who it is and how it is doing. Its limits live on a
        separate name that its own key cannot change.
      </PageHeader>

      {/* agent.ko-rema.eth */}
      <section className="box fade-up bg-ink text-paper">
        <div className="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
          <div className="flex min-w-0 items-center gap-4">
            <PixelAgent mood="ok" className="h-16 w-auto shrink-0" />
            <div className="min-w-0">
              <h2 className="break-all font-display text-2xl uppercase leading-none sm:text-4xl">
                {AGENT_NAME}
              </h2>
              <p className="mt-2.5 break-all font-mono text-xs text-paper/75">
                {agent?.address ? `Resolves to ${agent.address}` : loading ? "Resolving..." : ""}
              </p>
            </div>
          </div>
          <span className="chip border-paper text-paper">
            <Lock className="h-3 w-3" /> Agent key: text records only
          </span>
        </div>

        {agentFailed ? (
          <p className="border-t-[1.5px] border-paper/40 p-5 font-mono text-xs leading-relaxed text-paper/75 sm:px-6">
            We could not reach ENS just now. Try Refresh in a moment.
          </p>
        ) : (
          <>
            <dl className="grid grid-cols-2 gap-px border-t-[1.5px] border-paper/40 bg-paper/40 sm:grid-cols-4">
              <Cell k="Loans underwritten" v={agent?.identity ? agent.identity.loansUnderwritten || "0" : "..."} />
              <Cell k="Attacks refused" v={agent?.identity ? agent.identity.attacksBlocked || "0" : "..."} />
              <Cell k="Bad debt" v={agent?.identity ? `$${agent.identity.badDebtUsdc || "0.00"}` : "..."} />
              <Cell k="Hedera account" v={agent?.identity ? agent.identity.hederaAccount || "Not published" : "..."} />
            </dl>
            <p className="border-t-[1.5px] border-paper/40 bg-ink px-5 py-3 font-mono text-[11px] text-paper/65 sm:px-6">
              Last written by the agent: {formatEnsUpdatedAt(agent?.identity?.updatedAt)}. Refused attacks
              include the Bonzo replays anyone can start from the Borrow page.
            </p>
            <div className="grid gap-px border-t-[1.5px] border-paper/40 bg-paper/40 md:grid-cols-2">
              <div className="bg-ink p-5 sm:p-6">
                <div className="label text-paper/65">Endpoints</div>
                <ul className="mt-3 space-y-2 font-mono text-xs">
                  {webUrl && <EndpointLink label="Web" href={webUrl} />}
                  {apiUrl && <EndpointLink label="API" href={apiUrl} />}
                  {agent?.records["agent-endpoint[x402]"] && (
                    <EndpointLink label="x402 (paid)" href={agent.records["agent-endpoint[x402]"]} />
                  )}
                  {!webUrl && !apiUrl && <li className="text-paper/70">{loading ? "Resolving..." : "No endpoints published."}</li>}
                </ul>
                <div className="label mt-6 text-paper/65">ERC-8004 identity</div>
                <ul className="mt-3 space-y-2 font-mono text-xs">
                  {ERC8004_REGISTRATIONS.map((r) => (
                    <li key={r.chainId} className="flex flex-wrap items-center gap-2">
                      <a href={r.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 underline decoration-paper/40 underline-offset-4 hover:text-signal">
                        Agent {r.agentId} on {r.chain} <ExternalLink className="h-3 w-3" />
                      </a>
                      {agent?.verified[r.ensip25Key] ? (
                        <span className="inline-flex items-center gap-1 text-paper/80">
                          <ShieldCheck className="h-3.5 w-3.5" /> confirmed by this name
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
                <p className="mt-3 font-mono text-[11px] leading-relaxed text-paper/60">
                  The name carries an ENSIP-25 record for each registration, so anyone can check the
                  link both ways.
                </p>
              </div>
              <div className="bg-ink p-5 sm:p-6">
                <div className="label text-paper/65">What the agent says it does (agent-context)</div>
                <pre className="mt-3 max-h-80 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-paper/90">
                  {agent?.records["agent-context"] || (loading ? "Resolving..." : "Not published.")}
                </pre>
              </div>
            </div>
          </>
        )}
      </section>

      {/* policy.ko-rema.eth */}
      <section className="box fade-up bg-paper">
        <div className="flex flex-wrap items-start justify-between gap-4 border-b-[1.5px] border-ink p-5 sm:p-6">
          <div className="min-w-0">
            <div className="label text-ink/65">The rulebook</div>
            <h2 className="mt-2 break-all font-display text-2xl uppercase leading-none sm:text-4xl">
              {POLICY_ENS_NAME}
            </h2>
          </div>
          <span className="chip chip-ok">
            <Lock className="h-3 w-3" /> Agent cannot edit
          </span>
        </div>
        <p className="border-b-[1.5px] border-ink px-5 py-4 text-[15px] leading-relaxed text-ink/85 sm:px-6">
          The agent reads these limits before every decision. This name uses its own resolver, and
          the agent&apos;s key has no permission on it. Only the owners of {ENS_ROOT_DOMAIN} can change a
          number, and every change is a public transaction.
        </p>
        {policyFailed ? (
          <p className="p-5 font-mono text-xs sm:px-6">
            {loading ? "Resolving..." : "We could not read the rulebook just now. Try Refresh in a moment."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full border-collapse font-mono text-xs">
              <thead>
                <tr className="border-b-[1.5px] border-ink text-left">
                  <th className="label px-5 py-3 font-normal text-ink/65 sm:px-6">Rule</th>
                  <th className="label px-3 py-3 text-right font-normal text-ink/65">Value</th>
                  <th className="label hidden px-5 py-3 font-normal text-ink/65 md:table-cell sm:px-6">Record</th>
                </tr>
              </thead>
              <tbody>
                {POLICY_ROWS.map((row) => (
                  <tr key={row.key} className="border-b border-ink/20 last:border-b-0">
                    <td className="px-5 py-3 font-sans text-[14px] leading-snug sm:px-6">{row.label}</td>
                    <td className="whitespace-nowrap px-3 py-3 text-right text-sm font-semibold tabular-nums">
                      {policy ? row.format(policy.records[row.key] || "") || "Not read, tap Refresh" : "..."}
                    </td>
                    <td className="hidden px-5 py-3 text-ink/60 md:table-cell sm:px-6">{row.key}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            {policy?.resolver && (
              <p className="border-t-[1.5px] border-ink px-5 py-3 font-mono text-[11px] text-ink/65 sm:px-6">
                Resolver{" "}
                <a
                  href={`https://sepolia.etherscan.io/address/${policy.resolver}`}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-4 hover:text-signal"
                >
                  {policy.resolver}
                </a>
              </p>
            )}
          </div>
        )}
      </section>

      <BorrowerLookup />
    </div>
  );
}

function BorrowerLookup() {
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BorrowerCreditView | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setResult(null);
    setMessage(null);
    const value = input.trim();
    if (!ethers.isAddress(value)) {
      setMessage("That does not look like a wallet address. It should start with 0x and have 42 characters.");
      return;
    }
    setBusy(true);
    try {
      setResult(await resolveBorrowerCredit(value));
    } catch {
      setMessage("We could not reach ENS just now. Please try again in a moment.");
    } finally {
      setBusy(false);
    }
  };

  const tier = result?.records[BORROWER_KEYS.creditTier] || "new";
  const tierCopy = TIER_COPY[tier] ?? TIER_COPY.new;

  return (
    <section className="box fade-up bg-paper">
      <div className="border-b-[1.5px] border-ink p-5 sm:p-6">
        <div className="label text-ink/65">Credit names</div>
        <h2 className="mt-2 font-display text-2xl uppercase leading-none sm:text-4xl">Look up a borrower</h2>
        <p className="mt-3 max-w-[62ch] text-[15px] leading-relaxed text-ink/85">
          Every borrower gets a name under borrowers.{ENS_ROOT_DOMAIN}, owned by their own wallet. The
          agent registers it on the first loan and writes the result of each loan to it. Borrowers who
          repay get better terms next time.
        </p>
        <form onSubmit={onSubmit} className="mt-5 flex flex-col gap-3 sm:flex-row">
          <label htmlFor="borrower" className="sr-only">
            Wallet address
          </label>
          <input
            id="borrower"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder="0x wallet address"
            spellCheck={false}
            autoComplete="off"
            className="field min-w-0 flex-1 font-mono"
          />
          <button type="submit" disabled={busy} className="btn shrink-0">
            <Search className="h-3.5 w-3.5" />
            {busy ? "Looking up" : "Look up"}
          </button>
        </form>
        <button
          type="button"
          onClick={() => setInput("0xb2157a3d50501F45E32C3a435916C703F4C26B94")}
          className="mt-2 font-mono text-[11px] text-ink/60 underline underline-offset-4 hover:text-signal"
        >
          Try the demo borrower
        </button>
      </div>

      {message && (
        <div className="p-5 sm:p-6">
          <Notice tone="warn">{message}</Notice>
        </div>
      )}

      {result && !result.exists && (
        <div className="p-5 sm:p-6">
          <Notice tone="warn" title={result.name}>
            This wallet has no credit name yet. It gets one with its first loan.
          </Notice>
        </div>
      )}

      {result && result.exists && !result.ownedByAddress && (
        <div className="p-5 sm:p-6">
          <Notice tone="stop" title={result.name}>
            This name belongs to a different wallet, so its record does not count for this one.
          </Notice>
        </div>
      )}

      {result && result.exists && result.ownedByAddress && (
        <div className="space-y-4 p-5 sm:p-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="break-all font-display text-xl uppercase leading-none sm:text-2xl">{result.name}</div>
              <div className="mt-1.5 break-all font-mono text-[11px] text-ink/65">Owned by {result.owner}</div>
            </div>
            <span className={`chip ${tierCopy.tone}`}>{tierCopy.label}</span>
          </div>
          <p className="text-[14px] leading-relaxed text-ink/80">{tierCopy.note}</p>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <DataBox label="Loans repaid" value={result.records[BORROWER_KEYS.loansRepaid] || "0"} invert />
            <DataBox label="Liquidated" value={result.records[BORROWER_KEYS.loansLiquidated] || "0"} />
            <DataBox label="Last loan" value={formatLastLoan(result.records[BORROWER_KEYS.lastLoan])} />
            <DataBox label="Updated" value={formatDate(result.records[BORROWER_KEYS.updatedAt])} />
          </div>
        </div>
      )}
    </section>
  );
}

function formatLastLoan(v: string | undefined): string {
  if (!v) return "None";
  const [id, outcome] = v.split(":");
  return outcome ? `${id} ${outcome}` : id;
}

function formatDate(v: string | undefined): string {
  if (!v) return "Never";
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? v : d.toLocaleString();
}

function Cell({ k, v }: { k: string; v: string }) {
  return (
    <div className="min-w-0 bg-ink p-4">
      <dt className="label text-paper/65">{k}</dt>
      <dd className="mt-2 truncate font-mono text-sm font-semibold" title={v}>
        {v}
      </dd>
    </div>
  );
}

function EndpointLink({ label, href }: { label: string; href: string }) {
  return (
    <li className="flex flex-wrap items-center gap-2">
      <span className="w-10 text-paper/65">{label}</span>
      <a href={href} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 break-all underline decoration-paper/40 underline-offset-4 hover:text-signal">
        {href} <ExternalLink className="h-3 w-3 shrink-0" />
      </a>
    </li>
  );
}
