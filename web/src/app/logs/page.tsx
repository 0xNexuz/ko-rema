"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw, ScrollText } from "lucide-react";
import { fetchLogs, LogEntry } from "@/lib/api";

export default function LogsPage() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchLogs();
      setLogs(res.logs);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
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
          <h1 className="text-xl font-semibold text-white">Hedera Consensus Service (HCS) Audit Log</h1>
          <p className="mt-1 text-sm text-slate-400">
            Read directly from Hedera Mirror Node. Every underwriting verdict, AI strategy choice,
            oracle-divergence alert, ENSv2 write, and liquidation chunk is anchored on HCS before
            execution.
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

      {error && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          {error}
        </div>
      )}

      <div className="space-y-3">
        {loading && logs.length === 0 ? (
          <div className="rounded-xl border border-hairline bg-panel p-8 text-center text-sm text-slate-500">
            Querying Hedera Mirror Node HCS topics...
          </div>
        ) : logs.length === 0 ? (
          <div className="rounded-xl border border-hairline bg-panel p-8 text-center text-sm text-slate-500">
            No HCS messages published on the configured topics yet.
          </div>
        ) : (
          logs.map((entry, idx) => (
            <div
              key={`${entry.hcsRef}-${idx}`}
              className="rounded-xl border border-hairline bg-panel p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <ScrollText className="h-4 w-4 text-emerald-400" />
                  <span
                    className={`rounded px-2 py-0.5 font-mono text-[11px] font-semibold ${
                      entry.record.eventType === "CIRCUIT_BREAKER_TRIPPED"
                        ? "bg-rose-500/20 text-rose-300"
                        : entry.record.eventType === "HEALTH_WARNING" ||
                            entry.record.eventType === "LIQUIDATION_CHUNK"
                          ? "bg-amber-500/20 text-amber-300"
                          : "bg-emerald-500/20 text-emerald-300"
                    }`}
                  >
                    {entry.record.eventType}
                  </span>
                  <span className="font-mono text-xs text-slate-300">{entry.record.ensName}</span>
                </div>

                <div className="font-mono text-[11px] text-slate-400">
                  HCS {entry.hcsRef} • {entry.consensusTimestamp}
                </div>
              </div>

              <p className="mt-2.5 text-sm text-slate-200">{entry.record.rationale}</p>

              <details className="mt-3">
                <summary className="cursor-pointer font-mono text-[11px] text-slate-500 hover:text-slate-300">
                  Inspect HCS JSON payload
                </summary>
                <pre className="mt-2 overflow-x-auto rounded-lg border border-hairline bg-obsidian p-3 font-mono text-[11px] text-slate-300">
                  {JSON.stringify(entry.record.payload, null, 2)}
                </pre>
              </details>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
