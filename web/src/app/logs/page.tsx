"use client";

import { useCallback, useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { fetchLogs, LogEntry } from "@/lib/api";
import { eventLine } from "@/lib/plain";
import { Notice, PageHeader } from "@/components/ui";
import { PixelAgent, PixelWindow } from "@/components/art/PixelAgent";

type LogFilter = "core" | "all" | "ens";

export default function LogsPage() {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<LogFilter>("core");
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

  const coreLogs = logs.filter((e) => e.record.eventType !== "ENS_RECORD_UPDATED");
  const ensLogs = logs.filter((e) => e.record.eventType === "ENS_RECORD_UPDATED");
  const visibleLogs =
    filter === "core" ? (coreLogs.length > 0 ? coreLogs : logs) : filter === "ens" ? ensLogs : logs;

  return (
    <div className="space-y-8">
      <PageHeader
        code="KR—05"
        meta="Read from Hedera Mirror Node"
        title="Audit"
        outline="log"
        action={
          <button onClick={load} className="btn btn-ghost shrink-0 !px-3 !py-2">
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            Refresh
          </button>
        }
      >
        Every underwriting verdict, strategy choice, oracle-divergence alert, ENSv2 write and
        liquidation chunk is written to Hedera Consensus Service (HCS) before it is executed.
      </PageHeader>

      {error && (
        <Notice tone="warn" title="Could not load the log">
          {error}
        </Notice>
      )}

      {logs.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              { id: "core", label: `Decisions & defense (${coreLogs.length})` },
              { id: "ens", label: `ENSv2 syncs (${ensLogs.length})` },
              { id: "all", label: `All HCS events (${logs.length})` },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              onClick={() => setFilter(tab.id)}
              className={`label border-[1.5px] border-ink px-3 py-2 transition-colors ${
                filter === tab.id ? "bg-ink text-paper" : "bg-paper text-ink hover:bg-paperDeep"
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {visibleLogs.length === 0 ? (
        <div className="blueprint box fade-up flex flex-col items-center gap-5 px-5 py-12 text-center sm:flex-row sm:justify-center sm:text-left">
          <PixelAgent lens mood="idle" className="h-20 w-auto shrink-0" />
          <PixelWindow title="HCS topics" className="max-w-md">
            {loading ? "Querying Hedera Mirror Node..." : "No HCS messages in this view yet."}
          </PixelWindow>
        </div>
      ) : (
        <ol className="box bg-paper">
          {visibleLogs.map((entry, idx) => {
            const tone =
              entry.record.eventType === "CIRCUIT_BREAKER_TRIPPED"
                ? "chip-stop"
                : entry.record.eventType === "HEALTH_WARNING" ||
                    entry.record.eventType === "LIQUIDATION_CHUNK"
                  ? "chip-warn"
                  : "chip-ok";
            return (
              <li
                key={`${entry.hcsRef}-${idx}`}
                className="fade-up grid gap-x-6 gap-y-3 border-t-[1.5px] border-ink p-4 first:border-t-0 sm:grid-cols-[7rem_1fr] sm:p-5"
                style={{ ["--d" as string]: `${Math.min(idx, 8) * 50}ms` }}
              >
                <div className="flex items-baseline gap-3 sm:block">
                  <div className="font-display text-4xl leading-none tabular-nums">
                    {String(entry.sequenceNumber).padStart(3, "0")}
                  </div>
                  <div className="label text-ink/65 sm:mt-2">Sequence</div>
                </div>

                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <span className={`chip ${tone}`}>{String(entry.record.eventType).replace(/_/g, " ").toLowerCase()}</span>
                    <span className="text-[15px] font-semibold">{eventLine(entry)?.title}</span>
                    <span className="break-all font-mono text-xs">{entry.record.ensName}</span>
                  </div>

                  <p className="mt-3 max-w-[75ch] text-[15px] leading-relaxed">
                    {eventLine(entry)?.body || entry.record.rationale}
                  </p>

                  <div className="mt-3 break-all font-mono text-[11px] text-ink/70">
                    HCS {entry.hcsRef} / {entry.consensusTimestamp}
                  </div>

                  <details className="group mt-3">
                    <summary className="label inline-flex cursor-pointer list-none items-center gap-2 underline decoration-signal decoration-2 underline-offset-4 hover:text-signal [&::-webkit-details-marker]:hidden">
                      <span className="inline-block transition-transform duration-200 group-open:rotate-90">
                        ▸
                      </span>
                      Inspect HCS payload
                    </summary>
                    <pre className="blueprint box fade-in mt-3 overflow-x-auto p-4 font-mono text-[11px] leading-relaxed">
                      {JSON.stringify(entry.record.payload, null, 2)}
                    </pre>
                  </details>
                </div>
              </li>
            );
          })}
        </ol>
      )}
    </div>
  );
}
