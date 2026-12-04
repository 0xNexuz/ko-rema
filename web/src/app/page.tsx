"use client";

import { useCallback, useEffect, useState } from "react";
import { ethers } from "ethers";
import {
  AlertTriangle,
  ArrowRight,
  BrainCircuit,
  CheckCircle2,
  Globe,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  ERC20_MINIMAL_ABI,
  LOAN_BOOK_ABI,
  MarketEnsRecords,
  MarketKey,
  ValuationDecision,
} from "@ko-rema/shared";
import { fetchMarkets, fetchQuote, MarketWithEns } from "@/lib/api";
import { ENS_ROOT_DOMAIN, resolveMarketFromEnsV2 } from "@/lib/ensv2";
import { useWallet } from "@/components/WalletProvider";

const MARKET_KEYS: MarketKey[] = ["hbarx", "hbar", "sauce"];

export default function BorrowPage() {
  const { address, signer, error: walletError, connectHashPack } = useWallet();
  const [markets, setMarkets] = useState<MarketWithEns[]>([]);
  const [marketKey, setMarketKey] = useState<MarketKey>("hbarx");
  const [ensDirectRecord, setEnsDirectRecord] = useState<MarketEnsRecords | null>(null);
  const [ensResolveError, setEnsResolveError] = useState<string | null>(null);

  const [collateralAmount, setCollateralAmount] = useState<string>("2000");
  const [requestedUsdc, setRequestedUsdc] = useState<string>("120");
  const [decision, setDecision] = useState<ValuationDecision | null>(null);
  const [loadingQuote, setLoadingQuote] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [txBanner, setTxBanner] = useState<{
    tone: "emerald" | "rose";
    title: string;
    detail: string;
  } | null>(null);
  const [apiError, setApiError] = useState<string | null>(null);

  const selectedEnsName = `${marketKey}.${ENS_ROOT_DOMAIN}`;

  // Load-bearing ENSv2 direct resolution (gates borrowing directly from on-chain ENSv2 state)
  const loadDirectEns = useCallback(async () => {
    setEnsResolveError(null);
    try {
      const rec = await resolveMarketFromEnsV2(selectedEnsName);
      setEnsDirectRecord(rec);
    } catch (err) {
      setEnsDirectRecord(null);
      setEnsResolveError(err instanceof Error ? err.message : String(err));
    }
  }, [selectedEnsName]);

  const loadMarkets = useCallback(async () => {
    try {
      const res = await fetchMarkets();
      setMarkets(res.markets);
      setApiError(null);
    } catch (err) {
      setApiError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  const refreshQuote = useCallback(async () => {
    const col = Number(collateralAmount);
    const req = Number(requestedUsdc);
    if (!Number.isFinite(col) || col <= 0 || !Number.isFinite(req) || req <= 0) {
      setDecision(null);
      return;
    }
    setLoadingQuote(true);
    try {
      const res = await fetchQuote({
        marketKey,
        collateralAmount: col,
        requestedUsdc: req,
      });
      setDecision(res.decision);
      setApiError(null);
    } catch (err) {
      setDecision(null);
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingQuote(false);
    }
  }, [marketKey, collateralAmount, requestedUsdc]);

  useEffect(() => {
    loadDirectEns();
  }, [loadDirectEns]);

  useEffect(() => {
    loadMarkets();
  }, [loadMarkets]);

  useEffect(() => {
    const t = setTimeout(refreshQuote, 350);
    return () => clearTimeout(t);
  }, [refreshQuote]);

  const activeMarket = markets.find((m) => m.key === marketKey);

  // ENSv2 status=paused immediately gates borrowing in the UI without trusting the backend
  const ensPaused = ensDirectRecord?.status === "paused";
  const discoveredLoanBook =
    ensDirectRecord?.loanbook || process.env.NEXT_PUBLIC_LOANBOOK_ADDRESS || "";

  async function handleOnChainRequest() {
    if (ensPaused) return;
    if (!signer || !address) {
      await connectHashPack();
      return;
    }
    if (!discoveredLoanBook || discoveredLoanBook === ethers.ZeroAddress) {
      setTxBanner({
        tone: "rose",
        title: "LoanBook address not discovered",
        detail: `No LoanBook contract address resolved from ${selectedEnsName} (ENSv2 "loanbook" text record) or NEXT_PUBLIC_LOANBOOK_ADDRESS.`,
      });
      return;
    }
    if (!activeMarket) {
      setTxBanner({
        tone: "rose",
        title: "Market metadata unavailable",
        detail: "Live market telemetry must load before submitting an on-chain borrow request.",
      });
      return;
    }

    setSubmitting(true);
    setTxBanner(null);
    try {
      const colRaw = ethers.parseUnits(collateralAmount, activeMarket.decimals);
      const reqRaw = ethers.parseUnits(requestedUsdc, 6);

      const token = new ethers.Contract(activeMarket.tokenAddress, ERC20_MINIMAL_ABI, signer);
      const allowance: bigint = await token.allowance(address, discoveredLoanBook);
      if (allowance < colRaw) {
        const approveTx = await token.approve(discoveredLoanBook, colRaw);
        await approveTx.wait();
      }

      const loanBook = new ethers.Contract(discoveredLoanBook, LOAN_BOOK_ABI, signer);
      const reqTx = await loanBook.requestLoan(activeMarket.tokenAddress, colRaw, reqRaw);
      const rc = await reqTx.wait();

      setTxBanner({
        tone: "emerald",
        title: `Loan request broadcast on Hedera (tx ${(rc?.hash ?? reqTx.hash).slice(0, 14)}...)`,
        detail:
          "Ko-Rema Loop 1 is underwriting your request against live SaucerSwap exit liquidity, logging to HCS, and executing approveLoan/rejectLoan on-chain.",
      });
    } catch (err) {
      setTxBanner({
        tone: "rose",
        title: "On-chain request failed",
        detail: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-6">
      {/* Hero Banner */}
      <section className="rounded-xl border border-hairline bg-panel p-6">
        <p className="font-mono text-xs uppercase tracking-widest text-emerald-400">
          Autonomous Hedera Credit Agent • ENSv2-Gated Execution
        </p>
        <h1 className="mt-1 text-2xl font-semibold tracking-tight text-white">
          Lend against the exit, not the price.
        </h1>
        <p className="mt-1.5 max-w-3xl text-sm text-slate-400">
          Ko-Rema evaluates HBARX, HBAR, and SAUCE collateral at{" "}
          <span className="font-mono text-slate-200">
            min(oracle, live SaucerSwap V2 + V3 exit quote)
          </span>
          . An autonomous AI strategy brain operates inside deterministic safety invariants, anchors
          every decision to HCS, and publishes live circuit-breaker &amp; risk state to{" "}
          <span className="font-mono text-emerald-400">{ENS_ROOT_DOMAIN}</span>.
        </p>
      </section>

      {/* Load-Bearing ENSv2 Circuit Breaker Banner */}
      {ensPaused && (
        <div className="flex items-start gap-3 rounded-xl border border-rose-500/50 bg-rose-500/15 p-4 text-rose-200">
          <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
          <div>
            <div className="text-sm font-semibold">
              Market Paused on ENSv2 ({selectedEnsName} → status=paused)
            </div>
            <p className="mt-1 text-xs text-rose-200/90">
              Borrowing is directly disabled by the on-chain ENSv2 text record written by the
              autonomous agent via Enhanced Access Control (EAC). This safety gate operates
              independently of the backend API.
            </p>
          </div>
        </div>
      )}

      {walletError && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-xs text-rose-200">
          {walletError}
        </div>
      )}

      {apiError && (
        <div className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200">
          Live agent API diagnostic: {apiError}
        </div>
      )}

      {txBanner && (
        <div
          className={`rounded-xl border p-4 text-sm ${
            txBanner.tone === "rose"
              ? "border-rose-500/40 bg-rose-500/10 text-rose-200"
              : "border-emerald-500/40 bg-emerald-500/10 text-emerald-200"
          }`}
        >
          <div className="font-semibold">{txBanner.title}</div>
          <p className="mt-1 text-xs opacity-90">{txBanner.detail}</p>
        </div>
      )}

      <div className="grid gap-6 lg:grid-cols-12">
        {/* Left: Request Form */}
        <div className="space-y-5 rounded-xl border border-hairline bg-panel p-6 lg:col-span-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
              1. Collateral &amp; Request
            </h2>
            <span className="inline-flex items-center gap-1 font-mono text-[11px] text-emerald-400">
              <Globe className="h-3 w-3" />
              {selectedEnsName}
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2">
            {MARKET_KEYS.map((k) => {
              const m = markets.find((x) => x.key === k);
              const selected = marketKey === k;
              return (
                <button
                  key={k}
                  onClick={() => setMarketKey(k)}
                  className={`rounded-lg border p-2.5 text-left transition ${
                    selected
                      ? "border-emerald-500/60 bg-emerald-500/10"
                      : "border-hairline bg-panelElevated hover:border-slate-600"
                  }`}
                >
                  <div className="font-semibold text-white">{k.toUpperCase()}</div>
                  <div className="mt-0.5 font-mono text-[11px] text-slate-400">
                    {m ? `$${m.exitPriceUsd.toFixed(4)}` : "live"}
                  </div>
                </button>
              );
            })}
          </div>

          {/* Direct ENSv2 Discovery Box */}
          <div className="rounded-lg border border-hairline bg-obsidian p-3 font-mono text-[11px]">
            <div className="flex items-center justify-between text-slate-400">
              <span>Direct ENSv2 Resolution</span>
              <span className={ensPaused ? "text-rose-400" : "text-emerald-400"}>
                {ensDirectRecord ? `status=${ensDirectRecord.status}` : "unresolved"}
              </span>
            </div>
            {ensDirectRecord ? (
              <div className="mt-2 grid grid-cols-2 gap-1.5 text-slate-300">
                <span>haircut: {ensDirectRecord.haircut || "—"}</span>
                <span>maxLTV: {ensDirectRecord.maxLTV || "—"}</span>
                <span>capacity: {ensDirectRecord.capacity || "—"}</span>
                <span>hcs: {ensDirectRecord.hcsTopic || "—"}</span>
              </div>
            ) : (
              <div className="mt-1.5 text-slate-500">
                {ensResolveError || `Resolving ${selectedEnsName} from ENSv2...`}
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-400">
              Deposit Collateral ({marketKey.toUpperCase()})
            </label>
            <input
              type="number"
              min="1"
              step="100"
              value={collateralAmount}
              onChange={(e) => setCollateralAmount(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-hairline bg-obsidian px-3.5 py-2.5 font-mono text-lg text-white outline-none focus:border-emerald-500"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-slate-400">
              Requested Borrow (USDC)
            </label>
            <input
              type="number"
              min="1"
              step="10"
              value={requestedUsdc}
              onChange={(e) => setRequestedUsdc(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-hairline bg-obsidian px-3.5 py-2.5 font-mono text-lg text-white outline-none focus:border-emerald-500"
            />
          </div>

          <button
            onClick={handleOnChainRequest}
            disabled={submitting || ensPaused}
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-500 px-4 py-3 text-sm font-semibold text-slate-950 transition hover:bg-emerald-400 disabled:cursor-not-allowed disabled:bg-slate-700 disabled:text-slate-400"
          >
            {ensPaused ? (
              "Borrowing Paused by ENSv2 Circuit Breaker"
            ) : submitting ? (
              "Submitting On-Chain Transaction..."
            ) : !address ? (
              "Connect HashPack to Request Loan"
            ) : (
              <>
                Deposit &amp; Request Loan On-Chain
                <ArrowRight className="h-4 w-4" />
              </>
            )}
          </button>
        </div>

        {/* Right: AI Strategy + Deterministic Safety Envelope */}
        <div className="space-y-5 rounded-xl border border-hairline bg-panel p-6 lg:col-span-7">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold uppercase tracking-wider text-slate-300">
              2. AI Strategy &amp; Exit Underwriting Quote
            </h2>
            {loadingQuote && (
              <span className="font-mono text-xs text-slate-400">
                Querying SaucerSwap V2/V3 &amp; Strategy Agent...
              </span>
            )}
          </div>

          {decision ? (
            <>
              <div
                className={`flex items-start gap-3 rounded-xl border p-4 ${
                  decision.action === "REJECT"
                    ? "border-rose-500/40 bg-rose-500/10"
                    : decision.action === "DOWNSIZE_APPROVE"
                      ? "border-amber-500/40 bg-amber-500/10"
                      : "border-emerald-500/40 bg-emerald-500/10"
                }`}
              >
                {decision.action === "REJECT" ? (
                  <ShieldAlert className="mt-0.5 h-5 w-5 shrink-0 text-rose-400" />
                ) : decision.action === "DOWNSIZE_APPROVE" ? (
                  <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-amber-400" />
                ) : (
                  <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-400" />
                )}
                <div className="flex-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-semibold text-white">
                      {decision.action === "APPROVE"
                        ? `Approved: $${decision.approvedUsdc.toFixed(2)} USDC`
                        : decision.action === "DOWNSIZE_APPROVE"
                          ? `Downsized: $${decision.approvedUsdc.toFixed(2)} USDC (requested $${decision.requestedUsdc.toFixed(2)})`
                          : `Rejected: ${decision.reasonCode}`}
                    </span>
                    {decision.strategy && (
                      <span className="inline-flex items-center gap-1 rounded bg-obsidian/80 px-2 py-0.5 font-mono text-[11px] text-cyan-300">
                        <BrainCircuit className="h-3 w-3" />
                        {decision.strategy.strategyAction} ({decision.strategy.modelUsed})
                      </span>
                    )}
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-slate-200">
                    {decision.explanation}
                  </p>
                  {decision.strategy?.clampedByGuardrail && (
                    <div className="mt-2 inline-flex items-center gap-1 rounded bg-amber-500/20 px-2 py-0.5 font-mono text-[10px] text-amber-200">
                      <ShieldCheck className="h-3 w-3" />
                      {decision.strategy.guardrailNote}
                    </div>
                  )}
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="rounded-lg border border-hairline bg-obsidian p-4">
                  <div className="text-[11px] uppercase tracking-wider text-slate-400">
                    Oracle Valuation
                  </div>
                  <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-slate-200">
                    ${decision.oracleValueUsdc.toFixed(2)}
                  </div>
                  <div className="mt-1 font-mono text-xs text-slate-500">
                    ${decision.oraclePriceUsd.toFixed(4)} / {decision.collateralSymbol}
                  </div>
                </div>

                <div className="rounded-lg border border-emerald-500/30 bg-obsidian p-4">
                  <div className="text-[11px] uppercase tracking-wider text-emerald-400">
                    Live SaucerSwap Exit Quote
                  </div>
                  <div className="mt-1 font-mono text-2xl font-semibold tabular-nums text-white">
                    ${decision.exitQuote.bestExitUsdc.toFixed(2)}
                  </div>
                  <div className="mt-1 font-mono text-xs text-slate-400">
                    ${decision.exitQuote.effectiveExitPriceUsd.toFixed(4)} /{" "}
                    {decision.collateralSymbol} • {decision.exitQuote.routeDescription}
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <MetricBox
                  label="Applied Haircut"
                  value={`${(decision.haircutBps / 100).toFixed(2)}%`}
                  accent={decision.manipulationFlagged ? "rose" : "amber"}
                />
                <MetricBox
                  label="Strategy Max LTV"
                  value={`${(decision.effectiveLtvBps / 100).toFixed(1)}%`}
                />
                <MetricBox
                  label="Exit Capacity"
                  value={`$${decision.liquidationCapacityUsdc.toFixed(0)}`}
                  accent="emerald"
                />
                <MetricBox
                  label="Spot Divergence"
                  value={`${(decision.spotDivergenceBps / 100).toFixed(2)}%`}
                />
              </div>
            </>
          ) : (
            <div className="flex h-56 items-center justify-center rounded-lg border border-dashed border-hairline px-4 text-center text-sm text-slate-500">
              Live underwriting quote requires the autonomous agent running with Hedera RPC,
              SaucerSwap, and LLM strategy credentials configured.
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function MetricBox({
  label,
  value,
  accent,
}: {
  label: string;
  value: string;
  accent?: "emerald" | "amber" | "rose";
}) {
  const color =
    accent === "rose"
      ? "text-rose-400"
      : accent === "amber"
        ? "text-amber-300"
        : accent === "emerald"
          ? "text-emerald-400"
          : "text-white";
  return (
    <div className="rounded-lg border border-hairline bg-panelElevated p-3">
      <div className="text-[11px] text-slate-400">{label}</div>
      <div className={`mt-1 font-mono text-base font-semibold tabular-nums ${color}`}>{value}</div>
    </div>
  );
}
