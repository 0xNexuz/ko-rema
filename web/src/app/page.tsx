"use client";

import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { ethers } from "ethers";
import { ArrowRight, Check, ExternalLink, Loader2 } from "lucide-react";
import {
  ERC20_MINIMAL_ABI,
  LOAN_BOOK_ABI,
  MarketEnsRecords,
  MarketKey,
  ValuationDecision,
} from "@ko-rema/shared";
import { fetchMarkets, fetchPositions, fetchQuote, MarketWithEns, requestFaucet, startAttackReplay } from "@/lib/api";
import { ENS_ROOT_DOMAIN, resolveMarketFromEnsV2 } from "@/lib/ensv2";
import { reasonSentence, verdictHeadline } from "@/lib/plain";
import { useWallet } from "@/components/WalletProvider";
import { ExitSheet } from "@/components/art/ExitSheet";
import { BorrowBand } from "@/components/art/BorrowBand";
import { PixelAgent, PixelWindow, type AgentMood } from "@/components/art/PixelAgent";
import { AgentActivity, HowItDecides } from "@/components/HowItDecides";
import { ClosingCta, EnsSection, Faq, MainnetProof, UseItSection } from "@/components/LandingSections";
import { Corners, DataBox, Notice } from "@/components/ui";
import { Reveal } from "@/lib/motion";

const MARKET_KEYS: MarketKey[] = ["hbarx", "hbar", "sauce"];
const HASHSCAN = "https://hashscan.io/testnet";

/** Turns wallet and chain errors into one plain sentence for the page. */
function plainTxError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/user (rejected|denied)|ACTION_REJECTED|4001/i.test(msg)) return "You cancelled the request in your wallet.";
  if (/insufficient (funds|balance)|INSUFFICIENT_PAYER_BALANCE/i.test(msg)) {
    return "Your wallet doesn't have enough testnet HBAR for gas. Get test tokens first.";
  }
  if (/MarketPaused/i.test(msg)) return "This market is paused right now, so new loans can't be opened.";
  if (/TransferFailed|transfer amount exceeds|balance/i.test(msg)) {
    return "Your wallet doesn't hold enough of this collateral. Get test tokens first.";
  }
  if (/network|chain|296/i.test(msg)) return "Switch your wallet to Hedera Testnet and try again.";
  return "The request didn't go through. Please try again.";
}

const THINKING = [
  "Asking Coinbase, KuCoin, Gate and MEXC for the price",
  "Asking SaucerSwap what your amount really sells for",
  "Working out what it would cost to fake this price",
  "Checking your credit name on ENS",
  "The AI is choosing terms inside the rulebook",
];

type LoanStage = "approve" | "request" | "deciding" | "approved" | "rejected" | "failed";
interface LoanTrack {
  stage: LoanStage;
  symbol: string;
  collateral: string;
  approveTx?: string;
  requestTx?: string;
  loanId?: number;
  approvedUsdc?: number;
  hcsRef?: string;
  message?: string;
}

type ReplayStage = "starting" | "waiting" | "refused" | "failed";
interface ReplayTrack {
  stage: ReplayStage;
  loanId?: number;
  spikeTx?: string;
  requestTx?: string;
  hcsRef?: string;
  message?: string;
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
  const [thinkStep, setThinkStep] = useState(0);
  const [apiError, setApiError] = useState<string | null>(null);

  const [balance, setBalance] = useState<number | null>(null);
  const [faucetBusy, setFaucetBusy] = useState(false);
  const [faucetNote, setFaucetNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [loan, setLoan] = useState<LoanTrack | null>(null);
  const [replay, setReplay] = useState<ReplayTrack | null>(null);
  const loanRef = useRef<HTMLDivElement>(null);

  const selectedEnsName = `${marketKey}.${ENS_ROOT_DOMAIN}`;
  const sym = marketKey.toUpperCase();

  const loadDirectEns = useCallback(async () => {
    try {
      const rec = await resolveMarketFromEnsV2(selectedEnsName);
      setEnsDirectRecord(rec);
      setEnsResolveError(null);
    } catch {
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

  const quoteSeq = useRef(0);
  const refreshQuote = useCallback(async () => {
    const seq = ++quoteSeq.current;
    const col = Number(collateralAmount);
    const req = Number(requestedUsdc);
    if (!Number.isFinite(col) || col <= 0 || !Number.isFinite(req) || req <= 0) {
      setDecision(null);
      return;
    }
    setLoadingQuote(true);
    try {
      const res = await fetchQuote({ marketKey, collateralAmount: col, requestedUsdc: req, borrower: address ?? undefined });
      // An older answer (for an amount you have since changed) never replaces a newer one.
      if (seq !== quoteSeq.current) return;
      setDecision(res.decision);
      setApiError(null);
    } catch (err) {
      if (seq !== quoteSeq.current) return;
      setDecision(null);
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === quoteSeq.current) setLoadingQuote(false);
    }
  }, [marketKey, collateralAmount, requestedUsdc, address]);

  useEffect(() => {
    loadDirectEns();
  }, [loadDirectEns]);
  useEffect(() => {
    loadMarkets();
  }, [loadMarkets]);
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

  // Walk through the agent's checks while it works, so the wait shows what it is doing.
  useEffect(() => {
    if (!loadingQuote) return;
    setThinkStep(0);
    const t = setInterval(() => setThinkStep((s) => Math.min(s + 1, THINKING.length - 1)), 1100);
    return () => clearInterval(t);
  }, [loadingQuote]);

  const activeMarket = markets.find((m) => m.key === marketKey);
  const ensPaused = ensDirectRecord?.status === "paused";
  const discoveredLoanBook = ensDirectRecord?.loanbook || "";

  const loadBalance = useCallback(async () => {
    if (!signer || !address || !activeMarket) {
      setBalance(null);
      return;
    }
    try {
      // Read through the provider, not the signer: a brand new Hedera wallet has no account yet,
      // and a call sent "from" it fails until it first receives HBAR.
      const token = new ethers.Contract(activeMarket.tokenAddress, ERC20_MINIMAL_ABI, signer.provider);
      const raw: bigint = await token.balanceOf(address);
      setBalance(Number(ethers.formatUnits(raw, activeMarket.decimals)));
    } catch {
      setBalance((prev) => prev ?? 0);
    }
  }, [signer, address, activeMarket]);

  useEffect(() => {
    loadBalance();
  }, [loadBalance]);

  // Follow a submitted loan until the agent has decided on chain.
  useEffect(() => {
    if (!loan || loan.stage !== "deciding" || !address) return;
    let alive = true;
    const t = setInterval(async () => {
      try {
        const res = await fetchPositions(address);
        const p = res.positions.find((x) => x.loanId === loan.loanId);
        if (!alive || !p || p.status === "PENDING" || p.status === "NONE") return;
        if (p.status === "REJECTED") {
          setLoan((l) => l && { ...l, stage: "rejected", hcsRef: p.hcsRef });
        } else {
          setLoan((l) => l && { ...l, stage: "approved", approvedUsdc: p.principalUsdc, hcsRef: p.hcsRef });
          loadBalance();
        }
      } catch {
        /* keep polling */
      }
    }, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [loan, address, loadBalance]);

  // Follow the replayed attack until the agent has refused it.
  useEffect(() => {
    if (!replay || replay.stage !== "waiting" || replay.loanId == null) return;
    let alive = true;
    const t = setInterval(async () => {
      try {
        const res = await fetchPositions();
        const p = res.positions.find((x) => x.loanId === replay.loanId);
        if (!alive || !p || p.status === "PENDING" || p.status === "NONE") return;
        setReplay((r) => r && { ...r, stage: "refused", hcsRef: p.hcsRef });
      } catch {
        /* keep polling */
      }
    }, 4000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [replay]);

  async function handleOnChainRequest() {
    if (ensPaused) return;
    if (!signer || !address) {
      await connectHashPack();
      return;
    }
    // The loan contract comes from the market's ENS name. If the background read has not landed yet,
    // read it now (with a couple of retries) instead of failing the click.
    let loanBookAddr = discoveredLoanBook;
    for (let i = 0; (!loanBookAddr || loanBookAddr === ethers.ZeroAddress) && i < 3; i++) {
      try {
        const rec = await resolveMarketFromEnsV2(selectedEnsName);
        loanBookAddr = rec.loanbook || "";
        setEnsDirectRecord(rec);
      } catch {
        await new Promise((z) => setTimeout(z, 1500));
      }
    }
    if (!loanBookAddr || loanBookAddr === ethers.ZeroAddress || !activeMarket) {
      setLoan({ stage: "failed", symbol: sym, collateral: collateralAmount, message: "We could not read the market from ENS just now. Try again in a few seconds." });
      return;
    }
    const base: LoanTrack = { stage: "approve", symbol: sym, collateral: collateralAmount };
    setLoan(base);
    setTimeout(() => loanRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 50);
    try {
      const colRaw = ethers.parseUnits(collateralAmount, activeMarket.decimals);
      const reqRaw = ethers.parseUnits(requestedUsdc, 6);
      const token = new ethers.Contract(activeMarket.tokenAddress, ERC20_MINIMAL_ABI, signer);
      const allowance: bigint = await token.allowance(address, loanBookAddr);
      let approveTx: string | undefined;
      if (allowance < colRaw) {
        const tx = await token.approve(loanBookAddr, colRaw);
        await tx.wait();
        approveTx = tx.hash;
      }
      setLoan({ ...base, stage: "request", approveTx });
      const loanBook = new ethers.Contract(loanBookAddr, LOAN_BOOK_ABI, signer);
      const reqTx = await loanBook.requestLoan(activeMarket.tokenAddress, colRaw, reqRaw);
      const rc = await reqTx.wait();
      let loanId: number | undefined;
      for (const log of rc?.logs ?? []) {
        try {
          const parsed = loanBook.interface.parseLog(log);
          if (parsed?.name === "LoanRequested") loanId = Number(parsed.args.loanId);
        } catch {
          /* other contract's log */
        }
      }
      setLoan({ ...base, stage: "deciding", approveTx, requestTx: rc?.hash ?? reqTx.hash, loanId });
      loadBalance();
    } catch (err) {
      setLoan({ ...base, stage: "failed", message: plainTxError(err) });
    }
  }

  /** Reads the wallet's balance of the selected collateral straight from the chain, or null if it can't. */
  async function readBalance(): Promise<number | null> {
    if (!signer || !address || !activeMarket) return null;
    try {
      const token = new ethers.Contract(activeMarket.tokenAddress, ERC20_MINIMAL_ABI, signer.provider);
      const raw: bigint = await token.balanceOf(address);
      return Number(ethers.formatUnits(raw, activeMarket.decimals));
    } catch {
      return null;
    }
  }

  async function handleFaucet() {
    if (!address) {
      await connectHashPack();
      return;
    }
    setFaucetBusy(true);
    setFaucetNote(null);
    const before = (await readBalance()) ?? 0;
    try {
      const r = await requestFaucet({ address, marketKey });
      setFaucetNote({
        ok: true,
        text: `${r.amount.toLocaleString("en-US")} test ${r.symbol}${r.gasHbar > 0 ? ` and ${r.gasHbar} HBAR for gas` : ""} are in your wallet. Now ask for a loan below.`,
      });
      [3000, 7000, 12000].forEach((ms) => setTimeout(loadBalance, ms));
    } catch (err) {
      // Minting and sending gas takes a few seconds on chain, and a slow connection can drop before the
      // agent answers even though the tokens were sent. Check the wallet itself before calling it a failure.
      let after: number | null = null;
      for (let i = 0; i < 10; i++) {
        await new Promise((z) => setTimeout(z, 3000));
        after = await readBalance();
        if (after != null && after > before) break;
      }
      if (after != null && after > before) {
        setBalance(after);
        setFaucetNote({
          ok: true,
          text: `${Math.round(after - before).toLocaleString("en-US")} test ${sym} are in your wallet, with a little HBAR for gas. Now ask for a loan below.`,
        });
      } else {
        setFaucetNote({ ok: false, text: err instanceof Error ? err.message : "Please try again in a minute." });
      }
    } finally {
      setFaucetBusy(false);
    }
  }

  async function handleReplay() {
    setReplay({ stage: "starting" });
    try {
      const r = await startAttackReplay();
      setReplay({ stage: "waiting", loanId: r.loanId, spikeTx: r.oracleSpikeTxHash, requestTx: r.requestLoanTxHash });
    } catch (err) {
      setReplay({ stage: "failed", message: err instanceof Error ? err.message : "Please try again in a minute." });
    }
  }

  const mood: AgentMood = loadingQuote && !decision
    ? "idle"
    : !decision
      ? "idle"
      : decision.action === "REJECT"
        ? "stop"
        : decision.action === "DOWNSIZE_APPROVE"
          ? "warn"
          : "ok";
  const headline = decision
    ? verdictHeadline(decision)
    : loadingQuote
      ? "Thinking..."
      : apiError
        ? "The agent is waking up"
        : "Enter an amount to ask the agent";

  const hasTokens = (balance ?? 0) > 0;
  const steps = [
    { label: "Connect a wallet", done: !!address },
    { label: `Get free test ${sym}`, done: hasTokens },
    { label: "Ask the agent", done: !!decision },
    { label: "Sign and receive USDC", done: loan?.stage === "approved" },
  ];
  const offer = decision && decision.action !== "REJECT" ? decision.approvedUsdc : 0;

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
              Rulebook on ENS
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

      <Reveal>
        <HowItDecides />
      </Reveal>

      <Reveal>
        <AgentActivity />
      </Reveal>

      {ensPaused && (
        <div role="alert" className="box fade-up overflow-hidden bg-signal text-paper">
          <div className="hazard hazard-slide h-3 w-full text-ink" aria-hidden />
          <div className="flex items-start gap-4 p-4 sm:p-5">
            <PixelAgent mood="stop" className="h-14 w-auto shrink-0" />
            <div>
              <div className="font-display text-3xl uppercase leading-none sm:text-4xl">{sym} is paused.</div>
              <p className="mt-2 max-w-[70ch] text-[15px] leading-relaxed">
                The agent saw a price it did not trust and switched {sym} off, on the loan contract and on
                its ENS name {selectedEnsName}. It reopens by itself once the prices agree again. Pick another
                market to borrow now.
              </p>
            </div>
          </div>
        </div>
      )}

      <Reveal>
        <BorrowBand />
      </Reveal>

      {walletError && (
        <Notice tone="stop" title="Wallet">
          {walletError}
        </Notice>
      )}

      <section id="borrow" className="scroll-mt-32 space-y-5">
        <div className="flex flex-wrap items-end justify-between gap-3 border-b-[1.5px] border-ink pb-3">
          <h2 className="font-display text-4xl uppercase leading-none sm:text-5xl">Borrow on testnet</h2>
          <span className="label text-ink/70">Free test tokens. Real agent. Real Hedera transactions.</span>
        </div>

        <ol className="grid grid-cols-2 gap-px border-[1.5px] border-ink bg-ink sm:grid-cols-4">
          {steps.map((s, i) => (
            <li key={s.label} className={`flex items-center gap-2.5 px-3.5 py-3 ${s.done ? "bg-ink text-paper" : "bg-paper"}`}>
              <span className={`flex h-6 w-6 shrink-0 items-center justify-center border-[1.5px] font-mono text-[11px] ${s.done ? "border-paper bg-borrow text-ink" : "border-ink"}`}>
                {s.done ? <Check className="h-3.5 w-3.5" /> : i + 1}
              </span>
              <span className="text-[13px] font-semibold leading-tight">{s.label}</span>
            </li>
          ))}
        </ol>

        <div className="grid gap-6 lg:grid-cols-12">
          {/* Left: what you put in */}
          <div className="box space-y-5 bg-paper p-5 sm:p-6 lg:col-span-5">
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
                        setFaucetNote(null);
                      }
                    }}
                    className={`-ml-[1.5px] border-[1.5px] border-ink p-3 text-left transition-colors duration-200 first:ml-0 ${
                      selected ? "bg-ink text-paper" : "bg-paper hover:bg-paperDeep"
                    }`}
                  >
                    <div className="font-display text-xl uppercase leading-none">{k.toUpperCase()}</div>
                    <div className={`mt-1.5 font-mono text-[11px] ${selected ? "text-paper/75" : "text-ink/65"}`}>
                      {m ? `$${m.exitPriceUsd.toFixed(4)}` : "loading..."}
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Wallet and test tokens */}
            <div className="border-[1.5px] border-ink p-4">
              {!address ? (
                <>
                  <p className="text-[14px] leading-relaxed">Connect any EVM wallet on Hedera Testnet. You get free test tokens next.</p>
                  <button onClick={() => connectHashPack()} className="btn btn-borrow mt-3 w-full !py-3">
                    Connect wallet <ArrowRight className="h-4 w-4" />
                  </button>
                </>
              ) : (
                <>
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="label text-ink/70">Your {sym}</span>
                    <span className="font-mono text-lg font-semibold tabular-nums">
                      {balance == null ? "..." : balance.toLocaleString("en-US", { maximumFractionDigits: 2 })}
                    </span>
                  </div>
                  {hasTokens ? (
                    <button
                      id="faucet-btn"
                      onClick={handleFaucet}
                      disabled={faucetBusy}
                      className="mt-2 font-mono text-[12px] text-ink/70 underline underline-offset-4 hover:text-signal"
                    >
                      {faucetBusy ? "Sending test tokens..." : `Need more? Get test ${sym}`}
                    </button>
                  ) : (
                    <button id="faucet-btn" onClick={handleFaucet} disabled={faucetBusy} className="btn btn-borrow mt-3 w-full !py-3">
                      {faucetBusy ? (
                        <>
                          <Loader2 className="h-4 w-4 animate-spin" /> Sending test tokens...
                        </>
                      ) : (
                        <>
                          Get free test {sym} <ArrowRight className="h-4 w-4" />
                        </>
                      )}
                    </button>
                  )}
                  {faucetNote && (
                    <p className={`mt-3 border-l-4 pl-3 text-[13px] leading-relaxed ${faucetNote.ok ? "border-borrow" : "border-signal"}`} role="status">
                      {faucetNote.text}
                    </p>
                  )}
                </>
              )}
            </div>

            <div>
              <label htmlFor="collateral" className="label mb-2 block text-ink/75">
                Put up ({sym})
              </label>
              <input id="collateral" type="number" inputMode="decimal" min="1" step="100" value={collateralAmount} onChange={(e) => setCollateralAmount(e.target.value)} className="field" />
            </div>

            <div>
              <label htmlFor="requested" className="label mb-2 block text-ink/75">
                Borrow (USDC)
              </label>
              <input id="requested" type="number" inputMode="decimal" min="1" step="10" value={requestedUsdc} onChange={(e) => setRequestedUsdc(e.target.value)} className="field" />
              {decision && offer > 0 && Math.abs(offer - Number(requestedUsdc)) > 0.01 && (
                <button
                  onClick={() => setRequestedUsdc((Math.floor(offer * 100) / 100).toString())}
                  className="mt-2 font-mono text-[12px] underline decoration-signal decoration-2 underline-offset-4 hover:text-signal"
                >
                  The agent offers ${offer.toFixed(2)}. Use that.
                </button>
              )}
            </div>

            {address && (hasTokens || loan) && (
            <button onClick={handleOnChainRequest} disabled={ensPaused || loan?.stage === "approve" || loan?.stage === "request"} className="btn btn-borrow w-full !py-3.5">
              {ensPaused ? (
                `${sym} is paused`
              ) : !address ? (
                "Connect wallet to borrow"
              ) : loan?.stage === "approve" || loan?.stage === "request" ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" /> Confirm in your wallet...
                </>
              ) : (
                <>
                  Deposit and request loan <ArrowRight className="h-4 w-4" />
                </>
              )}
            </button>
            )}

            {loan && (
              <div ref={loanRef}>
                <LoanTracker loan={loan} />
              </div>
            )}

            <p className="font-mono text-[11px] leading-relaxed text-ink/65">
              Market rules read live from <span className="text-ink">{selectedEnsName}</span> on ENS:{" "}
              {ensDirectRecord
                ? `${ensDirectRecord.status === "paused" ? "paused" : "open"}, loans up to ${ensDirectRecord.maxLTV || "?"} of value, decisions logged to Hedera topic ${ensDirectRecord.hcsTopic || "?"}.`
                : ensResolveError || "reading..."}
            </p>
          </div>

          {/* Right: the agent's answer */}
          <div className="blueprint box relative p-5 sm:p-6 lg:col-span-7">
            <div className="flex flex-wrap items-end justify-between gap-2 border-b border-white/50 pb-4">
              <h3 className="font-display text-3xl uppercase leading-none">The agent&apos;s answer</h3>
              <span className="font-mono text-[11px] text-white/75">agent.{ENS_ROOT_DOMAIN}</span>
            </div>

            <div className="mt-5 flex items-end gap-3 sm:gap-4">
              <PixelAgent mood={mood} lens className="h-16 w-auto shrink-0 sm:h-20" />
              <PixelWindow title={`agent.${ENS_ROOT_DOMAIN}`} mood={mood} className="min-w-0 flex-1">
                <span aria-live="polite">{headline}</span>
              </PixelWindow>
            </div>

            {loadingQuote && !decision && (
              <ul className="mt-5 space-y-2 font-mono text-[12px]">
                {THINKING.map((t, i) => (
                  <li key={t} className={`flex items-center gap-2 ${i > thinkStep ? "text-white/35" : "text-white/90"}`}>
                    {i < thinkStep ? <Check className="h-3.5 w-3.5 text-borrow" /> : i === thinkStep ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <span className="h-3.5 w-3.5" />}
                    {t}
                  </li>
                ))}
              </ul>
            )}

            {decision ? (
              <div key={`${decision.action}-${decision.approvedUsdc}`} className={`fade-up ${loadingQuote ? "opacity-60" : ""}`}>
                <p className="mt-5 max-w-[62ch] text-[16px] leading-relaxed text-white">{reasonSentence(decision)}</p>

                <dl className="mt-5 grid gap-px border border-white/60 bg-white/60 sm:grid-cols-2 sm:[&>*:last-child:nth-child(odd)]:col-span-2">
                  <Fact k="Price on the exchanges" v={`${formatUnitPrice(decision.oraclePriceUsd)} per ${decision.collateralSymbol}`} />
                  <Fact k="What it sells for on SaucerSwap" v={`${formatUnitPrice(decision.exitQuote.effectiveExitPriceUsd)} per ${decision.collateralSymbol}`} />
                  {typeof decision.attackCostUsdc === "number" && (
                    <Fact
                      k="Cost to fake this price"
                      v={`${decision.attackCostDetail?.isLowerBound ? "at least " : ""}$${Math.round(decision.attackCostUsdc).toLocaleString("en-US")}`}
                    />
                  )}
                  {decision.borrowerCredit && (
                    <Fact
                      k="Your credit name on ENS"
                      v={`${decision.borrowerCredit.tier}${decision.borrowerCredit.adjustBps !== 0 ? ` (${decision.borrowerCredit.adjustBps > 0 ? "+" : ""}${(decision.borrowerCredit.adjustBps / 100).toFixed(1)}% LTV)` : ""}`}
                      note={decision.borrowerCredit.name}
                    />
                  )}
                </dl>

                {decision.strategy && (
                  <p className="mt-4 font-mono text-[11px] leading-relaxed text-white/75">
                    {decision.strategy.modelUsed.startsWith("rules")
                      ? "Decided by the rulebook (the AI did not answer in time)."
                      : decision.strategy.clampedByGuardrail
                        ? decision.action === "REJECT"
                          ? `The AI (${decision.strategy.modelUsed}) proposed a loan; the rulebook overruled it.`
                          : `The AI (${decision.strategy.modelUsed}) proposed more; the rulebook capped it at $${decision.approvedUsdc.toFixed(2)}.`
                        : `Terms chosen by the AI (${decision.strategy.modelUsed}) inside the rulebook.`}
                  </p>
                )}

                <div className="mt-6 space-y-5">
                  <ValueBar
                    label="Value by the price feed"
                    value={decision.oracleValueUsdc}
                    max={Math.max(decision.oracleValueUsdc, decision.exitQuote.bestExitUsdc)}
                    used={decision.oracleValueUsdc <= decision.exitQuote.bestExitUsdc}
                    note={`${formatUnitPrice(decision.oraclePriceUsd)} per ${decision.collateralSymbol}`}
                  />
                  <ValueBar
                    label="Value if sold on SaucerSwap now"
                    value={decision.exitQuote.bestExitUsdc}
                    max={Math.max(decision.oracleValueUsdc, decision.exitQuote.bestExitUsdc)}
                    used={decision.exitQuote.bestExitUsdc < decision.oracleValueUsdc}
                    note={`Real mainnet quote: ${decision.exitQuote.routeDescription}`}
                  />
                </div>
              </div>
            ) : (
              !loadingQuote && (
                <div className="mt-6 border border-dashed border-white/60 p-5">
                  <p className="max-w-[60ch] text-sm leading-relaxed text-white/90">
                    {apiError
                      ? "The agent runs on a free server that sleeps when idle. It is waking up; its answer appears here in under a minute."
                      : "Type how much you want to put up and borrow. The agent answers in a few seconds."}
                  </p>
                </div>
              )
            )}
          </div>
        </div>
      </section>

      {/* The attack replay, on its own */}
      <section className="box grid gap-0 bg-paper lg:grid-cols-12">
        <div className="space-y-4 border-b-[1.5px] border-ink p-5 sm:p-6 lg:col-span-5 lg:border-b-0 lg:border-r-[1.5px]">
          <div className="label text-signal">July 2026: $9M lost on Hedera</div>
          <h2 className="font-display text-4xl uppercase leading-none">Watch it stop the Bonzo attack</h2>
          <p className="text-[15px] leading-relaxed text-ink/85">
            An attacker put up about $3 of SAUCE, pushed a fake price into the oracle and borrowed millions
            against it. Press the button and the same attack runs for real on Hedera testnet: a fake price
            goes into the oracle, then someone asks for $500 against 250 SAUCE. No wallet needed.
          </p>
          <button id="replay-btn" onClick={handleReplay} disabled={replay?.stage === "starting" || replay?.stage === "waiting"} className="btn btn-borrow w-full !py-3">
            {replay?.stage === "starting" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Pushing the fake price...
              </>
            ) : replay?.stage === "waiting" ? (
              <>
                <Loader2 className="h-4 w-4 animate-spin" /> Waiting for the agent...
              </>
            ) : (
              "Replay the Bonzo attack"
            )}
          </button>
        </div>
        <div className="p-5 sm:p-6 lg:col-span-7">
          {!replay ? (
            <div className="flex h-full items-center gap-4">
              <PixelAgent mood="idle" className="h-16 w-auto shrink-0" />
              <p className="text-[15px] leading-relaxed text-ink/75">
                A normal lender reads the oracle and pays out $500. Ko-Rema checks what 250 SAUCE would really
                sell for, about two dollars, refuses, and pauses SAUCE for everyone until the prices agree.
              </p>
            </div>
          ) : (
            <ReplayTracker replay={replay} />
          )}
        </div>
      </section>

      <Reveal>
        <MainnetProof />
      </Reveal>
      <Reveal>
        <EnsSection />
      </Reveal>
      <Reveal>
        <UseItSection />
      </Reveal>
      <Reveal>
        <Faq />
      </Reveal>
      <Reveal>
        <ClosingCta />
      </Reveal>
    </div>
  );
}

function StepRow({ state, title, children }: { state: "done" | "active" | "todo" | "bad"; title: string; children?: ReactNode }) {
  return (
    <li className="flex gap-3">
      <span
        className={`mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center border-[1.5px] border-ink ${
          state === "done" ? "bg-borrow" : state === "bad" ? "bg-signal text-paper" : state === "active" ? "bg-coin" : "bg-paper"
        }`}
      >
        {state === "done" ? <Check className="h-3.5 w-3.5" /> : state === "active" ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : state === "bad" ? "!" : null}
      </span>
      <div className={`min-w-0 ${state === "todo" ? "text-ink/45" : ""}`}>
        <div className="text-[14px] font-semibold leading-snug">{title}</div>
        {children && <div className="mt-1 text-[13px] leading-relaxed text-ink/80">{children}</div>}
      </div>
    </li>
  );
}

function TxLink({ hash, label }: { hash?: string; label: string }) {
  if (!hash) return null;
  return (
    <a className="inline-flex items-center gap-1 font-mono text-[12px] underline underline-offset-4 hover:text-signal" href={`${HASHSCAN}/transaction/${hash}`} target="_blank" rel="noreferrer">
      {label} <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function HcsLink({ hcsRef }: { hcsRef?: string }) {
  if (!hcsRef) return null;
  const topic = hcsRef.split("#")[0];
  return (
    <a className="inline-flex items-center gap-1 font-mono text-[12px] underline underline-offset-4 hover:text-signal" href={`${HASHSCAN}/topic/${topic}`} target="_blank" rel="noreferrer">
      the agent&apos;s reason on Hedera <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function LoanTracker({ loan }: { loan: LoanTrack }) {
  const order: LoanStage[] = ["approve", "request", "deciding"];
  const idx = order.indexOf(loan.stage);
  const after = (i: number) => (loan.stage === "failed" ? "todo" : idx === -1 || idx > i ? "done" : idx === i ? "active" : "todo");
  return (
    <div className="border-[1.5px] border-ink bg-paperDeep p-4" aria-live="polite">
      <div className="label mb-3 text-ink/70">Your loan{loan.loanId != null ? ` #${loan.loanId}` : ""}</div>
      <ol className="space-y-3">
        <StepRow state={after(0)} title={`Let the loan contract hold your ${loan.collateral} ${loan.symbol}`}>
          {loan.stage === "approve" ? "Confirm the first request in your wallet." : <TxLink hash={loan.approveTx} label="approval" />}
        </StepRow>
        <StepRow state={after(1)} title="Send your loan request to Hedera">
          {loan.stage === "request" ? "Confirm the second request in your wallet." : <TxLink hash={loan.requestTx} label="request" />}
        </StepRow>
        <StepRow
          state={loan.stage === "deciding" ? "active" : loan.stage === "approved" ? "done" : loan.stage === "rejected" ? "bad" : "todo"}
          title="The agent checks the price and decides"
        >
          {loan.stage === "deciding" && "Usually under a minute. It writes its reason to Hedera before it acts."}
        </StepRow>
      </ol>
      {loan.stage === "approved" && (
        <div className="mt-4 border-l-4 border-borrow pl-3">
          <div className="font-display text-2xl uppercase leading-tight">${(loan.approvedUsdc ?? 0).toFixed(2)} USDC sent to your wallet</div>
          <p className="mt-1 text-[13px] leading-relaxed">
            The agent now watches this loan around the clock. See it under <a className="underline" href="/positions">Positions</a>, and read <HcsLink hcsRef={loan.hcsRef} />. The same flow{" "}
            <a className="underline" href="#mainnet">already ran on mainnet with real USDC</a>.
          </p>
        </div>
      )}
      {loan.stage === "rejected" && (
        <div className="mt-4 border-l-4 border-signal pl-3">
          <div className="font-display text-2xl uppercase leading-tight">The agent said no</div>
          <p className="mt-1 text-[13px] leading-relaxed">
            Your collateral was returned. Read <HcsLink hcsRef={loan.hcsRef} />.
          </p>
        </div>
      )}
      {loan.stage === "failed" && <p className="mt-3 border-l-4 border-signal pl-3 text-[13px]">{loan.message}</p>}
    </div>
  );
}

function ReplayTracker({ replay }: { replay: ReplayTrack }) {
  if (replay.stage === "failed") {
    return <p className="border-l-4 border-signal pl-3 text-[14px] leading-relaxed">The replay didn&apos;t start: {replay.message}</p>;
  }
  const started = replay.stage !== "starting";
  return (
    <div aria-live="polite">
      <ol className="space-y-3.5">
        <StepRow state={started ? "done" : "active"} title="A fake SAUCE price goes into the testnet oracle">
          <TxLink hash={replay.spikeTx} label="oracle write" />
        </StepRow>
        <StepRow state={started ? "done" : "todo"} title="The attacker asks for $500 against 250 SAUCE">
          {replay.loanId != null && <>Loan #{replay.loanId}. <TxLink hash={replay.requestTx} label="request" /></>}
        </StepRow>
        <StepRow state={replay.stage === "refused" ? "done" : started ? "active" : "todo"} title="The agent compares it with what SAUCE really sells for">
          {replay.stage === "waiting" && "Checking the exchanges and a real SaucerSwap quote..."}
        </StepRow>
        <StepRow state={replay.stage === "refused" ? "done" : "todo"} title="Refused, and SAUCE paused for everyone">
          {replay.stage === "refused" && (
            <>
              No money left the pool. <HcsLink hcsRef={replay.hcsRef} />.
            </>
          )}
        </StepRow>
      </ol>
      {replay.stage === "refused" && (
        <div className="mt-5 flex items-center gap-3 border-l-4 border-borrow pl-3">
          <PixelAgent mood="stop" className="h-12 w-auto shrink-0" />
          <p className="text-[14px] leading-relaxed">
            A normal lender would have paid out $500. SAUCE reopens by itself once the prices agree again.
          </p>
        </div>
      )}
    </div>
  );
}

function Fact({ k, v, note }: { k: string; v: string; note?: string }) {
  return (
    <div className="bg-blueprint p-3">
      <dt className="label text-white/70">{k}</dt>
      <dd className="mt-1.5 font-mono text-[15px] font-semibold tabular-nums text-white">{v}</dd>
      {note && <dd className="mt-1 truncate font-mono text-[10px] text-white/60">{note}</dd>}
    </div>
  );
}

function formatUsdValue(v: number): string {
  if (!Number.isFinite(v) || v >= 1e9) return "fake: over $1B";
  return `$${v.toFixed(2)}`;
}

function formatUnitPrice(p: number): string {
  if (!Number.isFinite(p) || p >= 1e9) return "a fake price (over $1B)";
  return `$${p < 1 ? p.toFixed(4) : p.toFixed(2)}`;
}

/** A value drawn as a dimensioned bar. The lower of the two is the one used. */
function ValueBar({ label, value, max, used, note }: { label: string; value: number; max: number; used: boolean; note: string }) {
  const pct = max > 0 && Number.isFinite(max) ? Math.max(4, (value / max) * 100) : 4;
  return (
    <div>
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className="label text-white/80">{label}</span>
        <span className="flex items-baseline gap-2">
          {used ? (
            <span className="bg-borrow px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-ink">Lends on this</span>
          ) : (
            <span className="font-mono text-[10px] uppercase tracking-wider text-[#ff8a85]">Ignored</span>
          )}
          <span className={`font-mono text-2xl font-semibold tabular-nums ${used ? "text-white" : "text-white/60 line-through decoration-[#e5332f] decoration-2"}`}>
            {formatUsdValue(value)}
          </span>
        </span>
      </div>
      <div className="relative mt-2 h-5">
        <div className={`bar-grow relative h-full border ${used ? "border-white bg-white" : "border-white/70 bg-transparent"}`} style={{ width: `${pct}%` }}>
          <span className="absolute -left-px -top-1.5 h-8 w-px bg-white/80" />
          <span className="absolute -right-px -top-1.5 h-8 w-px bg-white/80" />
        </div>
      </div>
      <div className="mt-2.5 break-words font-mono text-[11px] text-white/70">{note}</div>
    </div>
  );
}
