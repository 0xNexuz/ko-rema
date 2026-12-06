import type {
  AgentEnsIdentity,
  EnrichedPosition,
  HcsAuditRecord,
  MarketEnsRecords,
  MarketKey,
  MarketSnapshot,
  ValuationDecision,
} from "@ko-rema/shared";

import { discoverAgentApiFromEns } from "./ensv2";

/** Used only if agent.ko-rema.eth cannot be read; the app finds the agent through ENS first. */
const FALLBACK_API_BASE =
  process.env.NEXT_PUBLIC_AGENT_API_URL || "http://localhost:4000";

async function apiBase(): Promise<string> {
  return (await discoverAgentApiFromEns()) ?? FALLBACK_API_BASE;
}

export interface MarketWithEns extends MarketSnapshot {
  oracleSource?: string;
  ensRecords?: MarketEnsRecords | null;
}

export interface LogEntry {
  topicId: string;
  sequenceNumber: number;
  hcsRef: string;
  consensusTimestamp: string;
  record: HcsAuditRecord;
}

async function apiFetch<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`${await apiBase()}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        ...(init?.headers || {}),
      },
      cache: "no-store",
    });
  } catch {
    throw new Error("Can't reach the agent right now. It may be waking up, so try again in a few seconds.");
  }
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || "The agent is busy or waking up. Please try again in a few seconds.");
  }
  return (await res.json()) as T;
}

export interface AgentHeartbeat {
  loops?: {
    underwrite: { everySec: number; lastCheckAt: number | null };
    defense: { everySec: number; lastCheckAt: number | null };
  };
  hcs10?: { running: boolean; connections: number } | null;
}

export function fetchHeartbeat() {
  return apiFetch<AgentHeartbeat>("/health");
}

export function fetchMarkets() {
  return apiFetch<{ markets: MarketWithEns[] }>("/api/markets");
}

export function fetchQuote(payload: {
  marketKey: MarketKey;
  collateralAmount: number;
  requestedUsdc: number;
  borrower?: string;
}) {
  return apiFetch<{ decision: ValuationDecision }>("/api/quote", {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function fetchPositions(borrower?: string) {
  const qs = borrower ? `?borrower=${encodeURIComponent(borrower)}` : "";
  return apiFetch<{ positions: EnrichedPosition[] }>(`/api/positions${qs}`);
}

export function fetchLogs(topicId?: string) {
  const qs = topicId ? `?topicId=${encodeURIComponent(topicId)}` : "";
  return apiFetch<{ logs: LogEntry[] }>(`/api/logs${qs}`);
}

export function fetchEnsSummary() {
  return apiFetch<{
    rootDomain: string;
    network: string;
    universalResolver: string;
    permissionedResolver: string | null;
    agentIdentity: AgentEnsIdentity;
    markets: MarketEnsRecords[];
  }>("/api/ens");
}

export function requestFaucet(payload: { address: string; marketKey: MarketKey }) {
  return apiFetch<{
    symbol: string;
    amount: number;
    tokenAddress: string;
    mintTxHash: string;
    gasHbar: number;
    gasTxHash: string | null;
  }>("/api/faucet", { method: "POST", body: JSON.stringify(payload) });
}

export function startAttackReplay() {
  return apiFetch<{ loanId: number; oracleSpikeTxHash: string; requestLoanTxHash: string }>(
    "/api/replay-attack",
    { method: "POST" }
  );
}

export interface ScenarioInfo {
  kind: string;
  title: string;
  story: string;
  market: MarketKey;
}

export interface ScenarioResult {
  kind: string;
  title: string;
  story: string;
  simulated: true;
  evidence: string[];
  naive: { action: string; outcome: string };
  koRema: {
    action: string;
    amountUsdc?: number;
    sellTokens?: number;
    chunks?: number;
    reasoning: string;
    model: string;
    guardrailNote?: string;
    decidedBy?: "ai" | "rule_agreed" | "rule_overruled";
    reasonCode?: string;
    verdict?: string;
  };
  hcsRef?: string;
  ranAt: string;
}

export function fetchScenarios() {
  return apiFetch<{ scenarios: ScenarioInfo[] }>("/api/scenarios");
}

export function runScenario(kind: string) {
  return apiFetch<{ result: ScenarioResult }>("/api/scenario", {
    method: "POST",
    body: JSON.stringify({ kind }),
  });
}
