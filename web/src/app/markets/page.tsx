"use client";

import { useCallback, useEffect, useState } from "react";
import { Bot, Globe, Lock, RefreshCw } from "lucide-react";
import type { AgentEnsIdentity, MarketEnsRecords } from "@ko-rema/shared";
import { fetchMarkets, MarketWithEns } from "@/lib/api";
import {
  ENS_ROOT_DOMAIN,
  resolveAgentFromEnsV2,
  resolveMarketFromEnsV2,
} from "@/lib/ensv2";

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
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-xl font-semibold text-white">
            ENSv2 Agent Identity &amp; Live Markets
          </h1>
          <p className="mt-1 text-sm text-slate-400">
            Resolved directly from ENSv2 <span className="font-mono text-emerald-400">UniversalResolverV2</span> /{" "}
            <span className="font-mono text-emerald-400">PermissionedResolver</span>. Risk parameters
            are written autonomously by the agent under a scoped Enhanced Access Control (EAC) role.
          </p>
        </div>
        <button
          onClick={load}
          className="inline-flex items-center gap-1.5 rounded-lg border border-hairline bg-panel px-3 py-1.5 text-xs text-slate-300 hover:text-white"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          Refresh
        </button>
      </div>

      {/* Autonomous Agent ENSv2 Identity Card (agent.ko-rema.eth) */}
      <section className="rounded-xl border border-emerald-500/30 bg-panel p-6">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <Bot className="h-5 w-5 text-emerald-400" />
            <div>
              <h2 className="font-mono text-base font-semibold text-white">
                agent.{ENS_ROOT_DOMAIN}
              </h2>
              <p className="text-xs text-slate-400">
                Autonomous Credit Agent ENSv2 Identity &amp; Verifiable On-Chain Track Record
              </p>
            </div>
          </div>
          <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-1 font-mono text-[11px] text-emerald-300">
            <Lock className="h-3 w-3" /> EAC Scoped: ROLE_SET_TEXT Only
          </span>
        </div>

        {agentIdentity ? (
          <div className="mt-4 grid gap-2.5 font-mono text-xs sm:grid-cols-3 lg:grid-cols-6">
            <RecordRow k="hederaAccount" v={agentIdentity.hederaAccount || "—"} />
            <RecordRow k="hcsTopic" v={agentIdentity.hcsTopic || "—"} />
            <RecordRow k="loansUnderwritten" v={agentIdentity.loansUnderwritten || "0"} />
            <RecordRow k="attacksBlocked" v={agentIdentity.attacksBlocked || "0"} />
            <RecordRow k="badDebtUsdc" v={`$${agentIdentity.badDebtUsdc || "0.00"}`} />
            <RecordRow k="strategyModel" v={agentIdentity.strategyModel || "—"} />
          </div>
        ) : (
          <p className="mt-3 font-mono text-xs text-slate-500">
            Waiting for live ENSv2 resolution of agent.{ENS_ROOT_DOMAIN} (run setup:ensv2 with
            Sepolia/Mainnet resolver configured).
          </p>
        )}
      </section>

      {error && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          Live SaucerSwap / Agent telemetry diagnostic: {error}
        </div>
      )}

      {loading && markets.length === 0 ? (
        <div className="rounded-xl border border-hairline bg-panel p-8 text-center text-sm text-slate-500">
          Resolving ENSv2 subnames &amp; live SaucerSwap V2/V3 depth...
        </div>
      ) : (
        <div className="grid gap-6 md:grid-cols-3">
          {markets.map((m) => {
            const ens = directEnsMap[m.key] || m.ensRecords;
            const status = ens?.status || m.status;
            return (
              <div key={m.key} className="space-y-4 rounded-xl border border-hairline bg-panel p-5">
                <div className="flex items-start justify-between">
                  <div>
                    <div className="flex items-center gap-2">
                      <Globe className="h-4 w-4 text-emerald-400" />
                      <span className="font-mono text-sm font-semibold text-white">
                        {m.ensName}
                      </span>
                    </div>
                    <div className="mt-1 font-mono text-[11px] text-slate-400">
                      {m.symbol} • HTS {m.tokenId}
                    </div>
                  </div>
                  <span
                    className={`rounded-full px-2 py-0.5 font-mono text-[11px] uppercase ${
                      status === "paused"
                        ? "bg-rose-500/20 text-rose-300"
                        : status === "tightened"
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-emerald-500/20 text-emerald-300"
                    }`}
                  >
                    {status}
                  </span>
                </div>

                <div className="rounded-lg border border-hairline bg-obsidian p-3.5">
                  <div className="mb-2 text-[10px] uppercase tracking-wider text-slate-400">
                    ENSv2 Text Records
                  </div>
                  <div className="space-y-1.5 font-mono text-xs">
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
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 font-mono text-[11px]">
                  <div className="rounded-lg border border-hairline bg-panelElevated p-2.5">
                    <div className="text-[10px] text-slate-400">V2 Depth</div>
                    <div className="mt-0.5 text-emerald-400">${m.v2DepthUsdc.toLocaleString()}</div>
                  </div>
                  <div className="rounded-lg border border-hairline bg-panelElevated p-2.5">
                    <div className="text-[10px] text-slate-400">V3 Skew / Spread</div>
                    <div className="mt-0.5 text-cyan-400">
                      {m.orderbookTelemetry.bidAskSkew.toFixed(2)} /{" "}
                      {m.orderbookTelemetry.spreadBps} bps
                    </div>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

function RecordRow({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded bg-panelElevated/70 px-2.5 py-1.5">
      <span className="text-slate-400">{k}</span>
      <span className="truncate font-semibold text-white">{v}</span>
    </div>
  );
}
