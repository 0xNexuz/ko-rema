"use client";

import { useCallback, useEffect, useState } from "react";
import { Lock, RefreshCw } from "lucide-react";
import type { AgentEnsIdentity, MarketEnsRecords } from "@ko-rema/shared";
import { fetchMarkets, MarketWithEns } from "@/lib/api";
import {
  formatEnsUpdatedAt,
  ENS_ROOT_DOMAIN,
  resolveAgentFromEnsV2,
  resolveMarketFromEnsV2,
} from "@/lib/ensv2";
import { Notice, PageHeader } from "@/components/ui";
import { PixelAgent, PixelWindow } from "@/components/art/PixelAgent";

export default function MarketsPage() {
  const [markets, setMarkets] = useState<MarketWithEns[]>([]);
  const [agentIdentity, setAgentIdentity] = useState<AgentEnsIdentity | null>(null);
  const [directEnsMap, setDirectEnsMap] = useState<Record<string, MarketEnsRecords>>({});
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [marketRes, agentRec, hbarxRec, hbarRec, sauceRec] = await Promise.allSettled([
        fetchMarkets(),
        resolveAgentFromEnsV2(`agent.${ENS_ROOT_DOMAIN}`),
        resolveMarketFromEnsV2(`hbarx.${ENS_ROOT_DOMAIN}`),
        resolveMarketFromEnsV2(`hbar.${ENS_ROOT_DOMAIN}`),
        resolveMarketFromEnsV2(`sauce.${ENS_ROOT_DOMAIN}`),
      ]);

      if (marketRes.status === "fulfilled") {
        setMarkets(marketRes.value.markets);
      } else {
        setError(String(marketRes.reason));
      }

      if (agentRec.status === "fulfilled") {
        setAgentIdentity(agentRec.value);
      }

      const nextMap: Record<string, MarketEnsRecords> = {};
      if (hbarxRec.status === "fulfilled") nextMap.hbarx = hbarxRec.value;
      if (hbarRec.status === "fulfilled") nextMap.hbar = hbarRec.value;
      if (sauceRec.status === "fulfilled") nextMap.sauce = sauceRec.value;
      setDirectEnsMap(nextMap);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  return (
    <div className="space-y-8">
      <PageHeader
        code="KR—04"
        meta="Resolved from ENSv2"
        title="Markets and"
        outline="agent identity"
        action={
          <button onClick={load} className="btn btn-ghost shrink-0 !px-3 !py-2">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        }
      >
        Read straight from ENSv2 (<span className="font-mono text-[13px]">UniversalResolverV2</span>{" "}
        and <span className="font-mono text-[13px]">PermissionedResolver</span>). The agent writes
        each market&apos;s risk settings itself, under a scoped Enhanced Access Control (EAC) role.
      </PageHeader>

      {/* Agent ENSv2 identity card (agent.ko-rema.eth) */}
      <section className="box fade-up bg-ink text-paper">
        <div className="flex flex-wrap items-center justify-between gap-4 p-5 sm:p-6">
          <div className="flex min-w-0 items-center gap-4">
            <PixelAgent mood="ok" className="h-16 w-auto shrink-0" />
            <div className="min-w-0">
              <h2 className="break-all font-display text-2xl uppercase leading-none sm:text-4xl">
                agent.{ENS_ROOT_DOMAIN}
              </h2>
              <p className="label mt-2.5 leading-relaxed text-paper/70">
                Agent identity and on-chain track record
              </p>
            </div>
          </div>
          <span className="chip border-paper text-paper">
            <Lock className="h-3 w-3" /> EAC scope: text on its own keys only
          </span>
        </div>

        {agentIdentity ? (
          <dl className="grid grid-cols-2 gap-px border-t-[1.5px] border-paper/40 bg-paper/40 sm:grid-cols-3 lg:grid-cols-6">
            <IdentityCell k="hederaAccount" v={agentIdentity.hederaAccount || "—"} />
            <IdentityCell k="hcsTopic" v={agentIdentity.hcsTopic || "—"} />
            <IdentityCell k="loansUnderwritten" v={agentIdentity.loansUnderwritten || "0"} />
            <IdentityCell k="attacksBlocked" v={agentIdentity.attacksBlocked || "0"} />
            <IdentityCell k="badDebtUsdc" v={`$${agentIdentity.badDebtUsdc || "0.00"}`} />
            <IdentityCell k="strategyModel" v={agentIdentity.strategyModel || "—"} />
          </dl>
        ) : null}
        {agentIdentity ? (
          <p className="border-t-[1.5px] border-paper/40 px-5 py-3 font-mono text-[11px] text-paper/65 sm:px-6">
            ko-rema.updatedAt: {formatEnsUpdatedAt(agentIdentity.updatedAt)}
          </p>
        ) : (
          <p className="border-t-[1.5px] border-paper/40 p-5 font-mono text-xs leading-relaxed text-paper/75 sm:px-6">
            {loading
              ? `Resolving agent.${ENS_ROOT_DOMAIN} from ENSv2...`
              : `agent.${ENS_ROOT_DOMAIN} did not resolve. Check the Sepolia RPC and that setup:ensv2 has published the records.`}
          </p>
        )}
      </section>

      {error && (
        <Notice tone="warn" title="Agent not reachable">
          Live SaucerSwap depth comes from the Ko-Rema agent. Details: {error}
        </Notice>
      )}

      {markets.length === 0 ? (
        <div className="blueprint box fade-up flex flex-col items-center gap-5 px-5 py-12 text-center sm:flex-row sm:justify-center sm:text-left">
          <PixelAgent lens mood="idle" className="h-20 w-auto shrink-0" />
          <PixelWindow title="SaucerSwap V2 + V3" className="max-w-md">
            {loading
              ? "Resolving ENSv2 subnames and live depth..."
              : "No market depth yet. It appears when the agent is online."}
          </PixelWindow>
        </div>
      ) : (
        <div className="grid gap-6 md:grid-cols-3">
          {markets.map((m, i) => {
            const ens = directEnsMap[m.key] || m.ensRecords;
            const status = ens?.status || m.status;
            return (
              <article
                key={m.key}
                className="box fade-up flex flex-col bg-paper"
                style={{ ["--d" as string]: `${i * 90}ms` }}
              >
                <div className="flex items-start justify-between gap-3 border-b-[1.5px] border-ink p-4">
                  <div className="min-w-0">
                    <h3 className="font-display text-4xl uppercase leading-none">{m.symbol}</h3>
                    <div className="mt-2 break-all font-mono text-[11px] text-ink/70">
                      {m.ensName}
                    </div>
                    <div className="mt-0.5 font-mono text-[11px] text-ink/70">Priced as mainnet {m.tokenId} · testnet token {m.tokenAddress.slice(0, 8)}…</div>
                  </div>
                  <span
                    className={`chip ${
                      status === "paused"
                        ? "chip-stop"
                        : status === "tightened"
                          ? "chip-warn"
                          : "chip-ok"
                    }`}
                  >
                    {status}
                  </span>
                </div>

                <div className="flex-1 p-4">
                  <div className="label mb-3 text-ink/65">ENSv2 text records</div>
                  <dl className="font-mono text-xs">
                    <RecordRow k="haircut" v={ens?.haircut || `${(m.haircutBps / 100).toFixed(2)}%`} />
                    <RecordRow k="maxLTV" v={ens?.maxLTV || `${(m.maxLtvBps / 100).toFixed(1)}%`} />
                    <RecordRow
                      k="capacity"
                      v={ens?.capacity || `$${Math.round(m.liquidationCapacityUsdc).toLocaleString()}`}
                    />
                    <RecordRow k="hcsTopic" v={ens?.hcsTopic || m.hcsTopicId || "unset"} />
                    <RecordRow
                      k="loanbook"
                      v={ens?.loanbook ? `${ens.loanbook.slice(0, 8)}...` : "unset"}
                    />
                    <RecordRow k="updatedAt" v={formatEnsUpdatedAt(ens?.updatedAt)} />
                  </dl>
                </div>

                <div className="blueprint grid grid-cols-2 border-t-[1.5px] border-ink font-mono">
                  <div className="border-r border-white/50 p-3.5">
                    <div className="label text-white/70">V2 depth</div>
                    <div className="mt-2 text-sm font-semibold tabular-nums">
                      ${m.v2DepthUsdc.toLocaleString()}
                    </div>
                  </div>
                  <div className="p-3.5">
                    <div className="label text-white/70">V3 skew / spread</div>
                    <div className="mt-2 text-sm font-semibold tabular-nums">
                      {m.orderbookTelemetry.bidAskSkew.toFixed(2)} /{" "}
                      {m.orderbookTelemetry.spreadBps} bps
                    </div>
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}

function IdentityCell({ k, v }: { k: string; v: string }) {
  return (
    <div className="min-w-0 bg-ink p-4">
      <dt className="font-mono text-[11px] text-paper/65">{k}</dt>
      <dd className="mt-2 truncate font-mono text-sm font-semibold" title={v}>
        {v}
      </dd>
    </div>
  );
}

function RecordRow({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-baseline gap-2 py-1.5">
      <dt className="shrink-0 text-ink/70">{k}</dt>
      <span className="mb-1 flex-1 border-b border-dotted border-ink/50" aria-hidden />
      <dd className="truncate font-semibold" title={v}>
        {v}
      </dd>
    </div>
  );
}
