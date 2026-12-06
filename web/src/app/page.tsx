"use client";

import { useCallback, useEffect, useState } from "react";
import { ethers } from "ethers";
import { ArrowRight } from "lucide-react";
import {
  ERC20_MINIMAL_ABI,
  LOAN_BOOK_ABI,
  MarketEnsRecords,
  MarketKey,
  ValuationDecision,
} from "@ko-rema/shared";
import { fetchMarkets, fetchQuote, MarketWithEns, requestFaucet, startAttackReplay } from "@/lib/api";
import { ENS_ROOT_DOMAIN, resolveMarketFromEnsV2 } from "@/lib/ensv2";
import { useWallet } from "@/components/WalletProvider";
import { ExitSheet } from "@/components/art/ExitSheet";
import { BorrowBand } from "@/components/art/BorrowBand";
import { PixelAgent, PixelWindow, type AgentMood } from "@/components/art/PixelAgent";
import { Corners, DataBox, Notice } from "@/components/ui";
import { Reveal } from "@/lib/motion";

const MARKET_KEYS: MarketKey[] = ["hbarx", "hbar", "sauce"];

/** Turns wallet and chain errors into one plain sentence for the page. */
function plainTxError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/user (rejected|denied)|ACTION_REJECTED|4001/i.test(msg)) return "You cancelled the request in your wallet.";
  if (/insufficient (funds|balance)|INSUFFICIENT_PAYER_BALANCE/i.test(msg)) {
    return "Your wallet doesn't have enough testnet HBAR for gas. Use 'Get test tokens' first.";
  }
  if (/MarketPaused/i.test(msg)) return "This market is paused right now, so new loans can't be opened.";
  if (/TransferFailed|transfer amount exceeds|balance/i.test(msg)) {
    return "Your wallet doesn't hold enough of this collateral. Use 'Get test tokens' first.";
  }
  if (/network|chain|296/i.test(msg)) return "Switch your wallet to Hedera Testnet and try again.";
  return "The request didn't go through. Please try again.";
}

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
    try {
      const rec = await resolveMarketFromEnsV2(selectedEnsName);
      setEnsDirectRecord(rec);
      setEnsResolveError(null);
    } catch {
      // Keep the last good record on a failed refresh; only show an error if we never had one.
      setEnsDirectRecord((prev) => (prev?.ensName === selectedEnsName ? prev : null));
      setEnsResolveError(`Couldn't read ${selectedEnsName} from ENS just now.`);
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
        borrower: address ?? undefined,
      });
      setDecision(res.decision);
      setApiError(null);
    } catch (err) {
      setDecision(null);
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingQuote(false);
    }
  }, [marketKey, collateralAmount, requestedUsdc, address]);

  useEffect(() => {
    loadDirectEns();
  }, [loadDirectEns]);

  useEffect(() => {
    loadMarkets();
  }, [loadMarkets]);

  // Keep the market status live: the ENS record and the agent's market view are re-read every
  // 10 seconds, so a pause (or a reopen) shows up without reloading the page.
  useEffect(() => {
    const t = setInterval(() => {
      if (document.visibilityState !== "visible") return;
      loadDirectEns();
      loadMarkets();
    }, 10_000);
    return () => clearInterval(t);
  }, [loadDirectEns, loadMarkets]);

  useEffect(() => {
    const t = setTimeout(refreshQuote, 350);
    return () => clearTimeout(t);
  }, [refreshQuote]);

  const activeMarket = markets.find((m) => m.key === marketKey);

  // ENSv2 status=paused immediately gates borrowing in the UI without trusting the backend
  const ensPaused = ensDirectRecord?.status === "paused";
  const discoveredLoanBook =
    ensDirectRecord?.loanbook || "";

  async function handleOnChainRequest() {
    if (ensPaused) return;
    if (!signer || !address) {
      await connectHashPack();
      return;
    }
    if (!discoveredLoanBook || discoveredLoanBook === ethers.ZeroAddress) {
      setTxBanner({
        tone: "rose",
        title: "Loan contract not found yet",
        detail: `The app reads the loan contract address from ${selectedEnsName} on ENS and couldn't get it just now. Please try again in a moment.`,
      });
      return;
    }
    if (!activeMarket) {
      setTxBanner({
        tone: "rose",
        title: "Market data still loading",
        detail: "Give the live quote a moment to load, then try again.",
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
        title: "Loan request not sent",
        detail: plainTxError(err),
      });
    } finally {
      setSubmitting(false);
    }
  }

  const [faucetBusy, setFaucetBusy] = useState(false);
  const [replayBusy, setReplayBusy] = useState(false);

  async function handleFaucet() {
    if (!address) {
      await connectHashPack();
      return;
    }
    setFaucetBusy(true);
    setTxBanner(null);
    try {
      const r = await requestFaucet({ address, marketKey });
      setTxBanner({
        tone: "emerald",
        title: `Sent ${r.amount.toLocaleString("en-US")} test ${r.symbol} to your wallet`,
        detail:
          (r.gasHbar > 0 ? `Plus ${r.gasHbar} testnet HBAR for gas. ` : "") +
          `Token contract ${r.tokenAddress}. Now deposit it and request a loan.`,
      });
    } catch (err) {
      setTxBanner({ tone: "rose", title: "Test tokens not sent", detail: err instanceof Error ? err.message : "Please try again in a minute." });
    } finally {
      setFaucetBusy(false);
    }
  }

  async function handleReplay() {
    setReplayBusy(true);
    setTxBanner(null);
    try {
      const r = await startAttackReplay();
      setDecision(null);
      setMarketKey("sauce");
      setTxBanner({
        tone: "emerald",
        title: `Bonzo attack replay started: loan #${r.loanId} asks $500 for 250 SAUCE`,
        detail:
          "The testnet oracle now says SAUCE is worth a fortune. Watch the agent refuse the loan and pause SAUCE within a few seconds, then check the audit log.",
      });
    } catch (err) {
      setTxBanner({ tone: "rose", title: "Replay not started", detail: err instanceof Error ? err.message : "Please try again in a minute." });
    } finally {
      setReplayBusy(false);
    }
  }

  const mood: AgentMood = !decision
    ? "idle"
    : decision.action === "REJECT"
      ? "stop"
      : decision.action === "DOWNSIZE_APPROVE"
        ? "warn"
        : "ok";
  const verdict = decision
    ? decision.action === "APPROVE"
      ? `Approved: $${decision.approvedUsdc.toFixed(2)} USDC`
      : decision.action === "DOWNSIZE_APPROVE"
        ? `Downsized: $${decision.approvedUsdc.toFixed(2)} USDC (requested $${decision.requestedUsdc.toFixed(2)})`
        : `Rejected: ${decision.reasonCode}`
    : loadingQuote
      ? "Checking the exit on SaucerSwap..."
      : apiError
        ? "Agent offline. No live quote."
        : "Enter amounts to get a quote.";

  return (
    <div className="space-y-10 sm:space-y-14">
      {/* Poster */}
      <section className="grid items-start gap-8 lg:grid-cols-12 lg:gap-10">
        <div className="lg:col-span-7">
          <div className="label fade-in flex flex-wrap items-center gap-x-4 gap-y-2 text-ink/80">
            <span className="bg-ink px-2 py-1 text-paper">KR—01</span>
            <span>Autonomous credit agent</span>
            <span className="inline-flex items-center gap-2 text-signal">
              <span className="h-2 w-2 bg-signal" />
              ENSv2-gated
            </span>
          </div>

          <h1 className="mt-6 font-display text-[clamp(2.9rem,12.6vw,6.4rem)] uppercase leading-[0.98] lg:text-[clamp(4rem,7.9vw,6.4rem)]">
            <span className="line-mask">
              <span>Lend against</span>
            </span>
            <span className="line-mask">
              <span style={{ ["--d" as string]: "110ms" }}>the exit,</span>
            </span>
            <span className="line-mask relative !inline-block align-top">
              <span className="outline-text" style={{ ["--d" as string]: "220ms" }}>
                not the price.
              </span>
              <span
                className="strike absolute left-0 top-[52%] h-[0.075em] w-full bg-signal"
                aria-hidden
              />
            </span>
          </h1>

          <p
            className="fade-up mt-7 max-w-[58ch] text-base leading-relaxed text-ink/85 sm:text-[17px]"
            style={{ ["--d" as string]: "500ms" }}
          >
            An oracle can lie. A market can&apos;t. Ko-Rema lends USDC against HBARX, HBAR and
            SAUCE, and values that collateral at what it would actually sell for on SaucerSwap
            right now. An AI agent sets the terms inside fixed safety limits and writes every
            decision to Hedera before it acts.
          </p>

          <div
            className="fade-up mt-8 grid gap-3 sm:grid-cols-3"
            style={{ ["--d" as string]: "650ms" }}
          >
            <DataBox label="Collateral value" value="min(oracle, exit)" />
            <DataBox label="Decision log" value="Hedera HCS" />
            <DataBox label="Circuit breaker" value={ENS_ROOT_DOMAIN} invert />
          </div>

          <div
            className="fade-up mt-8 flex flex-wrap items-center gap-x-6 gap-y-4"
            style={{ ["--d" as string]: "800ms" }}
          >
            <a href="#borrow" className="btn btn-borrow">
              Get a quote
              <ArrowRight className="h-4 w-4" />
            </a>
            <a href="/lab" className="btn">
              Try to fool it
            </a>
            <a
              href="/logs"
              className="label underline decoration-signal decoration-2 underline-offset-[6px] hover:text-signal"
            >
              Read the audit log
            </a>
          </div>
        </div>

        <div className="relative mx-auto w-full max-w-[520px] lg:col-span-5 lg:max-w-none">
          <div className="relative p-2.5">
            <Corners />
            <ExitSheet className="block h-auto w-full shadow-hardLg" />
          </div>
          <p className="label mt-3 flex justify-between text-ink/70">
            <span>Fig. 01—02</span>
            <span>How a loan is priced</span>
          </p>
        </div>
      </section>

      {/* Load-bearing ENSv2 circuit breaker banner */}
      {ensPaused && (
        <div role="alert" className="box fade-up overflow-hidden bg-signal text-paper">
          <div className="hazard hazard-slide h-3 w-full text-ink" aria-hidden />
          <div className="flex items-start gap-4 p-4 sm:p-5">
            <PixelAgent mood="stop" className="h-14 w-auto shrink-0" />
            <div>
              <div className="font-display text-3xl uppercase leading-none sm:text-4xl">
                Market paused.
              </div>
              <p className="label mt-2 leading-relaxed">
                {selectedEnsName} → status=paused
              </p>
              <p className="mt-2 max-w-[70ch] font-mono text-xs leading-relaxed">
                Borrowing is switched off by the on-chain ENSv2 text record the agent wrote under
                its Enhanced Access Control (EAC) role. This gate works without the backend API.
              </p>
            </div>
          </div>
        </div>
      )}

      <Reveal>
        <BorrowBand />
      </Reveal>

      <div className="space-y-3 empty:hidden">
        {walletError && (
          <Notice tone="stop" title="Wallet">
            {walletError}
          </Notice>
        )}
        {apiError && (
          <Notice tone="warn" title="Agent not reachable">
            Quotes and market prices come from the Ko-Rema agent, which is not answering right
            now. Details: {apiError}
          </Notice>
        )}
        {txBanner && (
          <Notice tone={txBanner.tone === "rose" ? "stop" : "ok"} title={txBanner.title}>
            {txBanner.detail}
          </Notice>
        )}
      </div>

      <section id="borrow" className="grid scroll-mt-32 gap-6 lg:grid-cols-12">
        {/* Left: request form */}
        <Reveal className="lg:col-span-5">
          <div className="box h-full space-y-5 bg-paper p-5 sm:p-6">
            <div className="flex flex-wrap items-end justify-between gap-2 border-b-[1.5px] border-ink pb-4">
              <h2 className="font-display text-3xl uppercase leading-none">
                1. Collateral
              </h2>
              <span className="font-mono text-[11px] text-ink/70">{selectedEnsName}</span>
            </div>

            <div className="grid grid-cols-3" role="radiogroup" aria-label="Collateral market">
              {MARKET_KEYS.map((k) => {
                const m = markets.find((x) => x.key === k);
                const selected = marketKey === k;
                return (
                  <button
                    key={k}
                    id={`market-${k}`}
                    role="radio"
                    aria-checked={selected}
                    onClick={() => {
                      if (k !== marketKey) {
                        setMarketKey(k);
                        setDecision(null);
                      }
                    }}
                    className={`-ml-[1.5px] border-[1.5px] border-ink p-3 text-left transition-colors duration-200 first:ml-0 ${
                      selected ? "bg-ink text-paper" : "bg-paper hover:bg-paperDeep"
                    }`}
                  >
                    <div className="font-display text-xl uppercase leading-none">
                      {k.toUpperCase()}
                    </div>
                    <div
                      className={`mt-1.5 font-mono text-[11px] ${selected ? "text-paper/75" : "text-ink/65"}`}
                    >
                      {m ? `$${m.exitPriceUsd.toFixed(4)}` : "no price"}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Direct ENSv2 discovery box */}
            <div className="box p-3.5 font-mono text-[11px]">
              <div className="flex items-center justify-between gap-2">
                <span className="label text-ink/70">Direct ENSv2 resolution</span>
                <span
                  className={`chip ${
                    !ensDirectRecord ? "" : ensPaused ? "chip-stop" : "chip-ok"
                  }`}
                >
                  {ensDirectRecord ? `status=${ensDirectRecord.status}` : "unresolved"}
                </span>
              </div>
              {ensDirectRecord ? (
                <div className="mt-3 grid grid-cols-2 gap-x-4 gap-y-1.5">
                  <span>haircut: {ensDirectRecord.haircut || "—"}</span>
                  <span>maxLTV: {ensDirectRecord.maxLTV || "—"}</span>
                  <span>market capacity: {ensDirectRecord.capacity || "—"}</span>
                  <span className="text-ink/60">(published on ENS at the last regime change; the quote uses live numbers)</span>
                  <span className="truncate">hcs: {ensDirectRecord.hcsTopic || "—"}</span>
                </div>
              ) : (
                <div className="mt-2.5 break-words leading-relaxed text-ink/70">
                  {ensResolveError || `Resolving ${selectedEnsName} from ENSv2...`}
                </div>
              )}
            </div>

            <div>
              <label htmlFor="collateral" className="label mb-2 block text-ink/75">
                Deposit collateral ({marketKey.toUpperCase()})
              </label>
              <input
                id="collateral"
                type="number"
                inputMode="decimal"
                min="1"
                step="100"
                value={collateralAmount}
                onChange={(e) => setCollateralAmount(e.target.value)}
                className="field"
              />
            </div>

            <div>
              <label htmlFor="requested" className="label mb-2 block text-ink/75">
                Borrow (USDC)
              </label>
              <input
                id="requested"
                type="number"
                inputMode="decimal"
                min="1"
                step="10"
                value={requestedUsdc}
                onChange={(e) => setRequestedUsdc(e.target.value)}
                className="field"
              />
            </div>

            <button
              onClick={handleOnChainRequest}
              disabled={submitting || ensPaused}
              className="btn btn-borrow w-full !py-3.5"
            >
              {ensPaused ? (
                "Borrowing paused by ENSv2"
              ) : submitting ? (
                "Submitting on-chain..."
              ) : !address ? (
                "Connect wallet to request loan"
              ) : (
                <>
                  Deposit and request loan
                  <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>

            <div className="grid gap-2 sm:grid-cols-2">
              <button id="faucet-btn" onClick={handleFaucet} disabled={faucetBusy} className="btn w-full !py-2.5 text-sm">
                {faucetBusy ? "Sending test tokens..." : address ? `Get test ${marketKey.toUpperCase()}` : "Connect to get test tokens"}
              </button>
              <button id="replay-btn" onClick={handleReplay} disabled={replayBusy} className="btn w-full !py-2.5 text-sm">
                {replayBusy ? "Starting replay..." : "Replay the Bonzo attack"}
              </button>
            </div>
            <p className="text-[12px] leading-snug text-ink/70">
              Testnet only. Test tokens have no value. The replay pushes a fake SAUCE price into the
              testnet oracle and asks for $500 against 250 SAUCE, the same shape as the July 11 attack.
            </p>
          </div>
        </Reveal>

        {/* Right: the agent's quote, drawn on the drafting sheet */}
        <Reveal className="lg:col-span-7" delay={120}>
          <div className="blueprint box relative h-full p-5 sm:p-6">
            <div className="flex flex-wrap items-end justify-between gap-2 border-b border-white/50 pb-4">
              <h2 className="font-display text-3xl uppercase leading-none">2. Exit quote</h2>
              <span className="font-mono text-[11px] text-white/75" aria-live="polite">
                {loadingQuote ? "Querying SaucerSwap V2/V3 and the agent..." : "Sheet KR-02"}
              </span>
            </div>

            <div className="mt-5 flex items-end gap-3 sm:gap-4">
              <PixelAgent mood={mood} lens className="h-16 w-auto shrink-0 sm:h-20" />
              <PixelWindow
                title={`agent.${ENS_ROOT_DOMAIN}`}
                mood={mood}
                className="min-w-0 flex-1"
              >
                <span aria-live="polite">{verdict}</span>
              </PixelWindow>
            </div>

            {decision ? (
              <div key={`${decision.action}-${decision.approvedUsdc}`} className="fade-up">
                {decision.strategy && (
                  <div className="mt-4 font-mono text-[11px] text-white/80">
                    Strategy: {decision.strategy.strategyAction} ({decision.strategy.modelUsed})
                  </div>
                )}
                {decision.borrowerCredit && (
                  <div className="mt-1 font-mono text-[11px] text-white/80">
                    Your credit name {decision.borrowerCredit.name}: {decision.borrowerCredit.tier}
                    {decision.borrowerCredit.adjustBps !== 0 &&
                      ` (${decision.borrowerCredit.adjustBps > 0 ? "+" : ""}${(decision.borrowerCredit.adjustBps / 100).toFixed(1)}% LTV)`}
                  </div>
                )}
                {typeof decision.attackCostUsdc === "number" && (
                  <div className="mt-1 font-mono text-[11px] text-white/80">
                    Cost to fake this price right now: {decision.attackCostDetail?.isLowerBound ? "at least " : ""}${Math.round(decision.attackCostUsdc).toLocaleString("en-US")}
                  </div>
                )}
                {decision.explanation && (
                  <p className="mt-2 max-w-[68ch] text-sm leading-relaxed text-white/90">
                    {decision.explanation}
                  </p>
                )}
                {decision.strategy?.clampedByGuardrail && (
                  <div className="mt-3 inline-block border border-coin bg-coin px-2 py-1 font-mono text-[11px] text-ink">
                    Guardrail: {decision.strategy.guardrailNote}
                  </div>
                )}

                <div className="mt-6 space-y-5">
                  <ValueBar
                    label="Oracle valuation"
                    value={decision.oracleValueUsdc}
                    max={Math.max(decision.oracleValueUsdc, decision.exitQuote.bestExitUsdc)}
                    used={decision.oracleValueUsdc <= decision.exitQuote.bestExitUsdc}
                    note={`${formatUnitPrice(decision.oraclePriceUsd)} / ${decision.collateralSymbol}`}
                  />
                  <ValueBar
                    label="Live SaucerSwap exit quote"
                    value={decision.exitQuote.bestExitUsdc}
                    max={Math.max(decision.oracleValueUsdc, decision.exitQuote.bestExitUsdc)}
                    used={decision.exitQuote.bestExitUsdc < decision.oracleValueUsdc}
                    note={`${formatUnitPrice(decision.exitQuote.effectiveExitPriceUsd)} / ${decision.collateralSymbol}, ${decision.exitQuote.routeDescription}`}
                  />
                </div>

                <div className="mt-6 grid grid-cols-2 gap-px border border-white/60 bg-white/60 sm:grid-cols-4">
                  <Metric
                    label="Applied haircut"
                    value={`${(decision.haircutBps / 100).toFixed(2)}%`}
                    flag={decision.manipulationFlagged}
                  />
                  <Metric
                    label="Strategy max LTV"
                    value={`${(decision.effectiveLtvBps / 100).toFixed(1)}%`}
                  />
                  <Metric
                    label="Capacity for this size"
                    value={`$${decision.liquidationCapacityUsdc.toFixed(0)}`}
                  />
                  <Metric
                    label="Spot divergence"
                    value={`${(decision.spotDivergenceBps / 100).toFixed(2)}%`}
                  />
                </div>
              </div>
            ) : (
              <div className="mt-6 border border-dashed border-white/60 p-5">
                <p className="max-w-[60ch] text-sm leading-relaxed text-white/90">
                  A quote appears here once the Ko-Rema agent is online. It needs a Hedera RPC,
                  SaucerSwap and its strategy model configured before it can price an exit.
                </p>
                <div className="mt-5 space-y-4 opacity-60" aria-hidden>
                  <GhostBar label="Oracle valuation" width="88%" />
                  <GhostBar label="Live SaucerSwap exit quote" width="64%" />
                </div>
              </div>
            )}
          </div>
        </Reveal>
      </section>
    </div>
  );
}

function formatUsdValue(v: number): string {
  if (!Number.isFinite(v) || v >= 1e9) return "> $1B (spiked)";
  return `$${v.toFixed(2)}`;
}

function formatUnitPrice(p: number): string {
  if (!Number.isFinite(p) || p >= 1e9) return "> $1B (manipulated spike)";
  return `$${p.toFixed(4)}`;
}

/** A value drawn as a dimensioned bar. The lower of the two is the one used. */
function ValueBar({
  label,
  value,
  max,
  used,
  note,
}: {
  label: string;
  value: number;
  max: number;
  used: boolean;
  note: string;
}) {
  const pct = max > 0 ? Math.max(4, (value / max) * 100) : 4;
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="label text-white/80">{label}</span>
        <span className="flex items-baseline gap-2">
          {used ? (
            <span className="bg-borrow px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink">
              Used
            </span>
          ) : (
            <span className="font-mono text-[10px] uppercase tracking-wider text-[#ff8a85]">
              Not used
            </span>
          )}
          <span
            className={`font-mono text-2xl font-semibold tabular-nums ${
              used ? "text-white" : "text-white/60 line-through decoration-[#e5332f] decoration-2"
            }`}
          >
            {formatUsdValue(value)}
          </span>
        </span>
      </div>
      <div className="relative mt-2 h-5">
        <div
          className={`bar-grow relative h-full border ${
            used ? "border-white bg-white" : "border-white/70 bg-transparent"
          }`}
          style={{ width: `${pct}%` }}
        >
          <span className="absolute -left-px -top-1.5 h-8 w-px bg-white/80" />
          <span className="absolute -right-px -top-1.5 h-8 w-px bg-white/80" />
        </div>
      </div>
      <div className="mt-2.5 break-words font-mono text-[11px] text-white/70">{note}</div>
    </div>
  );
}

function GhostBar({ label, width }: { label: string; width: string }) {
  return (
    <div>
      <div className="label text-white/80">{label}</div>
      <div className="mt-2 h-4 border border-dashed border-white/70" style={{ width }} />
    </div>
  );
}

function Metric({ label, value, flag }: { label: string; value: string; flag?: boolean }) {
  return (
    <div className="bg-blueprint p-3">
      <div className="label text-white/70">{label}</div>
      <div
        className={`mt-2 font-mono text-base font-semibold tabular-nums ${
          flag ? "text-[#ff8a85]" : "text-white"
        }`}
      >
        {value}
      </div>
    </div>
  );
}
