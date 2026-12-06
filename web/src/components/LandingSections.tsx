import type { ReactNode } from "react";
import { ArrowRight, ExternalLink } from "lucide-react";
import { Reveal } from "@/lib/motion";

const MAIN = "https://hashscan.io/mainnet";
const TEST = "https://hashscan.io/testnet";
const ENS_APP = "https://sepolia.app.ens.domains";
const REPO = "https://github.com/0xNexuz/ko-rema";

function Ext({ href, children, light }: { href: string; children: ReactNode; light?: boolean }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      className={`inline-flex items-center gap-1 font-mono text-[12px] underline underline-offset-4 ${light ? "decoration-paper/40 hover:text-paper" : "decoration-signal decoration-2 hover:text-signal"}`}
    >
      {children} <ExternalLink className="h-3 w-3" />
    </a>
  );
}

function SectionHead({ kicker, title, children }: { kicker: string; title: string; children?: ReactNode }) {
  return (
    <div className="border-b-[1.5px] border-ink pb-4">
      <div className="label text-signal">{kicker}</div>
      <h2 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">{title}</h2>
      {children && <p className="mt-3 max-w-[70ch] text-[15px] leading-relaxed text-ink/85">{children}</p>}
    </div>
  );
}

const MAINNET_STEPS = [
  { what: "The agent bought its own pool money", detail: "Swapped 55 HBAR for 2.83 USDC through the real SaucerSwap router.", href: `${MAIN}/transaction/0xc1d397e1cd2eb6732404cc846e77d3a0187d43a2222ac8642503d6bbeab140e4`, label: "swap" },
  { what: "The loan contract went live", detail: "LoanBook with real USDC, a WHBAR market and the real SaucerSwap router.", href: `${MAIN}/contract/0x4FA25224F093D1887B029b6866f06CBE1226A459`, label: "contract" },
  { what: "A fresh wallet asked for 1.50 USDC", detail: "Against 32 HBAR wrapped as WHBAR.", href: `${MAIN}/transaction/0x2a735aa8eb454ec86063f47684de69dba0690c1394271b9589698bc5ac7ae33c`, label: "request" },
  { what: "The agent said: 1.18, not 1.50", detail: "Same code as the app: exchange prices, a real SaucerSwap quote, the AI. It wrote its reason to Hedera first, then acted.", href: `${MAIN}/transaction/0xaec92d5064e4f62e5bf00c308b089121806103a66f2efb89acb014d67ef64a41`, label: "decision", extra: { href: `${MAIN}/topic/0.0.10978953`, label: "its reason" } },
  { what: "Collateral sold through the real router", detail: "The liquidation path ran on mainnet: 4 WHBAR sold on SaucerSwap.", href: `${MAIN}/transaction/0x2409a40b1013d65e6c9362389cc2a55295deb5f0fb0bbbdbe4b9b949017219e1`, label: "sale" },
  { what: "Repaid, collateral returned", detail: "The borrower paid back and got the rest of the WHBAR.", href: `${MAIN}/transaction/0x2c1e025f2cf2e1af647ae91b4faa46e8051c54e6371a2bc5deee2bd8846d368f`, label: "repay" },
];

export function MainnetProof() {
  return (
    <section id="mainnet" className="grid scroll-mt-32 gap-8 lg:grid-cols-12 lg:gap-10">
      <div className="lg:col-span-5">
        <div className="lg:sticky lg:top-32">
          <div className="label text-signal">Proven with real USDC</div>
          <h2 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">It already ran on mainnet</h2>
          <p className="mt-4 max-w-[48ch] text-[15px] leading-relaxed text-ink/85">
            Testnet is where you try it. To prove the same code holds with real money, the agent ran one small loan
            end to end on Hedera mainnet. Every step is a real transaction you can open.
          </p>
          <div className="box mt-6 bg-ink p-5 text-paper">
            <div className="label text-paper/65">The borrower asked for</div>
            <div className="mt-1 font-mono text-2xl text-paper/60 line-through decoration-signal decoration-2">1.50 USDC</div>
            <div className="label mt-4 text-paper/65">The agent lent</div>
            <div className="mt-1 font-display text-5xl uppercase leading-none text-coin">1.18 USDC</div>
            <p className="mt-3 text-[13px] leading-relaxed text-paper/75">
              Because the collateral would only sell for $1.63 on SaucerSwap. It wrote that reason to Hedera before it acted.
            </p>
          </div>
        </div>
      </div>
      <ol className="relative lg:col-span-7">
        <span className="absolute bottom-3 left-[15px] top-3 w-[1.5px] bg-ink" aria-hidden />
        {MAINNET_STEPS.map((s, i) => (
          <li key={s.label} className="relative pb-7 pl-12 last:pb-0">
            <Reveal delay={i * 70}>
              <span
                className={`absolute left-0 top-0 flex h-8 w-8 items-center justify-center border-[1.5px] border-ink font-mono text-[11px] ${i === 3 ? "bg-coin" : "bg-paper"}`}
              >
                {String(i + 1).padStart(2, "0")}
              </span>
              <div className={i === 3 ? "box bg-ink p-4 text-paper" : ""}>
                <div className="font-display text-2xl uppercase leading-tight">{s.what}</div>
                <p className={`mt-1.5 max-w-[60ch] text-[14px] leading-relaxed ${i === 3 ? "text-paper/85" : "text-ink/80"}`}>{s.detail}</p>
                <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1">
                  <Ext href={s.href} light={i === 3}>
                    {s.label} on HashScan
                  </Ext>
                  {s.extra && (
                    <Ext href={s.extra.href} light={i === 3}>
                      {s.extra.label}
                    </Ext>
                  )}
                </div>
              </div>
            </Reveal>
          </li>
        ))}
      </ol>
    </section>
  );
}

const ENS_NAMES = [
  {
    name: "agent.ko-rema.eth",
    job: "Who the agent is",
    body: "Resolves to the key that signs every loan action. Carries its API, web and paid endpoints, and links to its ERC-8004 identity. Another agent needs only this name to find and use it.",
  },
  {
    name: "policy.ko-rema.eth",
    job: "The rulebook it cannot edit",
    body: "Its limits live here, on a name where the agent's key has no permission at all. Change a record and the agent's behaviour changes within a minute, no redeploy.",
  },
  {
    name: "borrowers.ko-rema.eth",
    job: "Credit names",
    body: "Each borrower gets a name the agent writes after every loan. Repay and your next loan gets more room. Get liquidated and it gets less.",
  },
  {
    name: "hbarx · hbar · sauce.ko-rema.eth",
    job: "Market status, in public",
    body: "Each market publishes its loan contract, limits and whether it is paused. The app finds the contract here, by name, and stops borrowing when the agent pauses.",
  },
];

export function EnsSection() {
  return (
    <section className="space-y-6">
      <SectionHead kicker="ENS, doing real work" title="Run by names, not by a server">
        Ko-Rema keeps who it is, what it may do and who it trusts on ENS names, on Sepolia. The agent can only
        write the exact records its job needs, and nothing on the rulebook.
      </SectionHead>
      <div className="grid gap-px border-[1.5px] border-ink bg-ink sm:grid-cols-2">
        {ENS_NAMES.map((n) => (
          <div key={n.name} className="bg-paper p-5">
            <div className="label text-ink/65">{n.job}</div>
            <div className="mt-2 break-all font-mono text-lg font-semibold">{n.name}</div>
            <p className="mt-2 text-[14px] leading-relaxed text-ink/85">{n.body}</p>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3">
        <a href="/agent" className="btn">
          See the agent and its rulebook <ArrowRight className="h-4 w-4" />
        </a>
        <Ext href={`${ENS_APP}/agent.ko-rema.eth`}>agent.ko-rema.eth on the ENS app</Ext>
        <Ext href={`${ENS_APP}/policy.ko-rema.eth`}>policy.ko-rema.eth</Ext>
      </div>
    </section>
  );
}

const WAYS = [
  { tag: "Free", title: "Ask over HTTP", body: "POST an amount, get the real exit value, the cost to fake the price and a yes, a smaller yes or a no.", proof: null },
  { tag: "0.05 to 0.1 HBAR", title: "Pay per answer with x402", body: "Your agent pays a tiny HBAR fee per answer and gets it back in the same call. No account, no key.", proof: { href: `${TEST}/transaction/0.0.9185802-1796517670-716071616`, label: "a paid answer" } },
  { tag: "Agent to agent", title: "Talk to it on HCS-10", body: "Open a connection on Hedera and ask in plain English: what is 50,000 SAUCE really worth? It answers on chain.", proof: { href: `${TEST}/topic/0.0.11758328`, label: "a live conversation" } },
  { tag: "By name", title: "Find it on ENS", body: "Resolve agent.ko-rema.eth and you get every endpoint, the signer and its ERC-8004 identity #439 on Hedera.", proof: { href: `${ENS_APP}/agent.ko-rema.eth`, label: "the name" } },
];

export function UseItSection() {
  return (
    <section className="box bg-ink text-paper">
      <div className="border-b-[1.5px] border-paper/40 p-5 sm:p-6">
        <div className="label text-coin">For builders</div>
        <h2 className="mt-2 font-display text-4xl uppercase leading-none sm:text-5xl">Plug it into your own agent</h2>
        <p className="mt-3 max-w-[70ch] text-[15px] leading-relaxed text-paper/85">
          A lending desk, a treasury bot or a vault can ask Ko-Rema before it trusts a price. Four ways in, all live today.
        </p>
      </div>
      <div className="grid gap-px bg-paper/30 sm:grid-cols-2 lg:grid-cols-4">
        {WAYS.map((w) => (
          <div key={w.title} className="bg-ink p-5">
            <div className="font-mono text-[11px] text-coin">{w.tag}</div>
            <div className="mt-2 font-display text-2xl uppercase leading-tight">{w.title}</div>
            <p className="mt-2 text-[14px] leading-relaxed text-paper/80">{w.body}</p>
            {w.proof && (
              <div className="mt-3">
                <Ext href={w.proof.href} light>
                  See {w.proof.label}
                </Ext>
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 border-t-[1.5px] border-paper/40 p-5 sm:p-6">
        <a href="/developers" className="btn btn-borrow">
          Copy the code <ArrowRight className="h-4 w-4" />
        </a>
        <Ext href={`${REPO}#run-it`} light>
          Run your own Ko-Rema
        </Ext>
        <Ext href={REPO} light>
          Source on GitHub
        </Ext>
      </div>
    </section>
  );
}

const FAQ = [
  { q: "Is this real money?", a: "The app runs on Hedera testnet with free test tokens, so you can try every step without risk. The same code already ran a real loan on mainnet with real USDC; the proof is above." },
  { q: "What does the AI actually decide?", a: "When lending, it sets the terms and can only make a loan smaller or safer. When a loan gets close to liquidation, it reads whether the drop is real or manufactured and chooses to hold, sell a little early, or sell in chunks. Fixed rules check every choice." },
  { q: "What if the AI is wrong or offline?", a: "The rulebook caps everything it proposes, and if the model does not answer, the safe default applies: lend only what the rules allow, and never sell into a crash the exchanges do not confirm." },
  { q: "Can the agent change its own limits?", a: "No. Its rulebook lives on policy.ko-rema.eth, a name where the agent's key has no permission. Only the owners can change it, in a public transaction." },
  { q: "Why would an attacker not just fake every price at once?", a: "Ko-Rema measures live what that would cost, across the SaucerSwap pool and the exchange order books, and keeps total lending in each market under half of it. Faking the price costs more than the loan is worth." },
];

export function Faq() {
  return (
    <section className="space-y-6">
      <SectionHead kicker="Questions" title="Fair questions" />
      <div className="divide-y-[1.5px] divide-ink border-[1.5px] border-ink bg-paper">
        {FAQ.map((f) => (
          <details key={f.q} className="group p-5">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 font-display text-xl uppercase leading-tight [&::-webkit-details-marker]:hidden">
              {f.q}
              <span className="font-mono text-lg transition-transform duration-200 group-open:rotate-45">+</span>
            </summary>
            <p className="mt-3 max-w-[75ch] text-[15px] leading-relaxed text-ink/85">{f.a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

export function ClosingCta() {
  return (
    <section className="box overflow-hidden bg-signal text-paper">
      <div className="hazard h-3 w-full text-ink" aria-hidden />
      <div className="flex flex-wrap items-center justify-between gap-6 p-6 sm:p-8">
        <div>
          <h2 className="font-display text-4xl uppercase leading-none sm:text-5xl">Try to fool it.</h2>
          <p className="mt-3 max-w-[55ch] text-[15px] leading-relaxed">
            Six attacks and market events, run on today&apos;s live market with the agent&apos;s real code, next to what a normal lender would do.
          </p>
        </div>
        <div className="flex flex-wrap gap-3">
          <a href="/lab" className="btn bg-paper text-ink">
            Open the Lab <ArrowRight className="h-4 w-4" />
          </a>
          <a href="#borrow" className="btn bg-ink text-paper">
            Borrow on testnet
          </a>
        </div>
      </div>
    </section>
  );
}
