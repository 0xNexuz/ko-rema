# Ko-Rema

> **An oracle can lie. A market can't.** Ko-Rema lends against the exit, not the price.

Ko-Rema is an AI lending agent on Hedera. You deposit a token as collateral and borrow USDC against it. Before lending, the agent checks what your collateral would **actually sell for right now** on SaucerSwap, and lends against that figure instead of trusting a quoted price.

**Live app:** [korema.vercel.app](https://korema.vercel.app) · **Repository:** [0xNexuz/ko-rema](https://github.com/0xNexuz/ko-rema) · **Agent status:** [ko-rema-agent.onrender.com/health](https://ko-rema-agent.onrender.com/health)

Built for [ETHGlobal Agentic Markets](https://ethglobal.com/events/agenticmarkets) on **Hedera** (Smartest DeFi Agent) and **ENS** (ENSv2).

![Ko-Rema home page](docs/images/hero.jpg)

---

## The story behind it

On July 11, 2026, Bonzo Lend, the largest lending app on Hedera, lost about **$9 million**. The attacker deposited roughly 250 SAUCE tokens, worth about **$3**, then fed a fake price into the third-party price feed (the "oracle") that Bonzo relied on. For a moment the feed said those tokens were worth a fortune, and the attacker borrowed against that number ([The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960)).

Bonzo's own contracts worked exactly as designed. The flaw was the question they asked: *"what does the price feed say this is worth?"*

Ko-Rema asks a different question: *"if I had to sell this collateral right now, how much USDC would I really get?"* Nobody could have sold $3 of SAUCE for $9 million, so a lender that checks the exit would have refused the loan. We built that lender, then replayed the same attack against it on Hedera testnet. It refused the loan, paused the market, and logged why. The transactions are linked [below](#proof-it-works).

---

## How a loan works

1. **You ask.** Pick a collateral token (HBARX, HBAR or SAUCE), an amount, and how much USDC you want.
2. **The agent gets two numbers.** The oracle price, and a live sell quote from SaucerSwap for your exact amount.
3. **It uses the lower one.** `collateral value = min(oracle value, exit quote)`. If the two disagree badly, that is treated as an attack: the loan is refused and the market is paused.
4. **It writes the decision down first.** The verdict and the reasoning go to a public, tamper-proof log on Hedera before any money moves.
5. **It acts.** The agent approves, downsizes or rejects the loan on-chain, then keeps watching the position. If the exit value falls too far, it sells the collateral in small chunks so the sale itself doesn't crash the price.

![A live quote from the agent](docs/images/quote.jpg)

*A real quote from the live app: the borrower asked for $120 and the agent downsized it to $89.37, showing which of the two valuations it used.*

---

## How the agent decides

There are two layers. The AI chooses the strategy; fixed rules decide what it is allowed to do.

**1. Fixed safety rules** ([`agent/src/math/valuation.ts`](agent/src/math/valuation.ts)). Plain math, no AI. The agent cannot override these.

| Rule | Default |
|---|---|
| Collateral is worth the lower of oracle value and exit quote | always |
| Refuse and pause the market if the oracle is above the real sell price by more than | 15% |
| Maximum loan-to-value, reduced as the exit gets worse | 70%, down to 35% |
| Never lend more than could be sold within this much slippage | 3% |
| Hard cap per loan | $500 testnet, $25 mainnet |

**2. AI strategy** ([`agent/src/adapters/strategyAgent.ts`](agent/src/adapters/strategyAgent.ts)). An LLM (GLM, Gemini or OpenAI) reads live SaucerSwap depth, order-book skew, spread, recent trades and oracle drift, then picks one action: approve, downsize, tighten the loan-to-value, unwind part of a position early, split a sale across V2 and V3, or pause the market. Anything it proposes outside the fixed rules is clamped back before execution.

---

## Proof it works

Everything below ran on Hedera testnet and can be checked on HashScan.

| What happened | Result | Evidence |
|---|---|---|
| Normal loan: 2,000 HBARX for $60 USDC | Approved by the agent | [approval tx](https://hashscan.io/testnet/transaction/0xd8a84769ca454b86b6d788c388ba81355c5851d80195ed413b67b76ac2150f31) |
| Bonzo attack replay: 250 SAUCE, oracle spiked to an absurd price | Real sell value was $1.76. Loan **rejected**, SAUCE market **paused** | [attack attempt](https://hashscan.io/testnet/transaction/0x567e2116dc978d0c63b0f65f56854a002de9e4f774eb3faf40b815a8069f2bf3) · [logged reason](https://hashscan.io/testnet/topic/0.0.11742474) |
| Unhealthy loan: 1,000 HBARX, health fell to 0.868 | Sold in 2 chunks, **$0.00 bad debt** | [chunk 1](https://hashscan.io/testnet/transaction/0x5a575d06ff0981507af85696f93cac19225b568ee1831ad561f28da8fc26a621) · [chunk 2](https://hashscan.io/testnet/transaction/0x3e10b61201548d0b72b8d272e1efc1407205a84b683f15811128686612b3d801) |

**What is real and what is not.** Loans, the decision log and ENS records are real transactions on Hedera testnet and Ethereum Sepolia, using test tokens. Sell quotes come from real SaucerSwap mainnet liquidity. The fake oracle (`MockOracle`) exists only to replay the attack and is never used for normal lending.

---

## Sponsor technology

### Hedera — Smartest DeFi Agent

| What the track asks for | Where Ko-Rema does it |
|---|---|
| An agent that decides and executes DeFi actions | Approves, rejects, pauses and liquidates through [`LoanBook.sol`](contracts/contracts/LoanBook.sol) on Hedera testnet. Only the agent can approve, reject and liquidate; pausing is limited to the agent and the owner. |
| Reacts to live data | Reads SaucerSwap V2 pools and the V3 order book, an oracle price and the Hedera Mirror Node on every decision. |
| Guardrails | The fixed safety rules above, enforced in code before every action. |
| A decision trail | Every verdict is posted to **Hedera Consensus Service (HCS)** before it is executed: [agent](https://hashscan.io/testnet/topic/0.0.11742470), [HBARX](https://hashscan.io/testnet/topic/0.0.11742471), [HBAR](https://hashscan.io/testnet/topic/0.0.11742472), [SAUCE](https://hashscan.io/testnet/topic/0.0.11742474). |

Hedera pieces used:

- **Smart Contract Service** runs `LoanBook.sol`, which holds collateral and USDC.
- **Token Service (HTS)** moves the tokens, through the `0x167` precompile.
- **Consensus Service (HCS)** is the audit log. The app's Audit log page reads it back.
- **Mirror Node** is where the app reads the log history from.
- **SaucerSwap**, Hedera's main exchange, is both the price check and the place collateral is sold.

### ENS — ENSv2

ENS gives the agent a public name and a public record, and acts as the app's off switch.

- **`agent.ko-rema.eth`** is the agent's identity. Its text records hold its Hedera account, its log topic, loans underwritten, attacks blocked, bad debt and the AI model in use.
- **`hbarx.ko-rema.eth`, `hbar.ko-rema.eth`, `sauce.ko-rema.eth`** hold each market's live risk settings: haircut, maximum loan-to-value, capacity and status.
- **Scoped permission (Enhanced Access Control).** The agent's key holds only `ROLE_SET_TEXT`. It can update those records and nothing else; it cannot move the names or change addresses, and the admin can revoke it in one transaction.
- **Circuit breaker.** The website reads the market's `status` record straight from ENSv2 in the browser ([`web/src/lib/ensv2.ts`](web/src/lib/ensv2.ts)). When the agent sets `status=paused`, borrowing is disabled in the app even if our own server is down.

![Markets page showing ENSv2 records](docs/images/markets.jpg)

*Each market's settings, read directly from ENSv2. SAUCE shows as paused after the attack replay.*

---

## For developers

```text
Wallet ──► Next.js app (web/) ──► LoanBook.sol (Hedera)
                │                        ▲
                │ reads ENSv2            │ approve / reject / pause / liquidate
                ▼                        │
        ENSv2 on Sepolia ◄── writes ── Agent (agent/)
        agent.ko-rema.eth               ├─ fixed safety rules
        hbarx / hbar / sauce            ├─ AI strategy (LLM)
                                        ├─ SaucerSwap V2 + V3 quotes
                                        ├─ oracle price
                                        └─ HCS decision log
```

| Folder | What is in it |
|---|---|
| `contracts/` | `LoanBook.sol`, test mocks, Hardhat tests, deploy script |
| `agent/` | The agent: safety rules, AI strategy, SaucerSwap, oracle, HCS and ENSv2 adapters, underwriting loop, defence loop, REST API |
| `web/` | Next.js app: Borrow, Positions, Markets, Audit log |
| `scripts/` | Setup and demo scripts |
| `shared/` | Addresses, types and ABIs |

### Run it

Needs Node 20 or newer.

```bash
npm install
cp .env.example .env        # fill in your keys
npm run build:shared
npm test                    # contract tests + safety-rule tests
```

```bash
npm --workspace=agent run setup:hcs            # create the HCS log topics
npm --workspace=contracts run deploy:testnet   # deploy LoanBook
npm --workspace=agent run setup:ensv2          # grant the scoped ENS role, publish records
npm run dev:agent                              # agent API on :4000
npm run dev:web                                # app on :3000
```

Demos, testnet only:

```bash
npm --workspace=agent run demo:attack      # replay the Bonzo attack
npm --workspace=agent run demo:liquidate   # multi-chunk liquidation
```

### Deployed addresses

| | Address |
|---|---|
| `LoanBook.sol` (Hedera testnet) | [`0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7`](https://hashscan.io/testnet/contract/0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7) |
| ENSv2 `PermissionedResolver` (Sepolia) | [`0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9`](https://sepolia.etherscan.io/address/0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9) |
| Agent ENS signer, `ROLE_SET_TEXT` only | `0x475679A5d556A62bd82C3c0a50945a5C4E3b13A4` |

Full manifests and every transaction hash: [`deployments.hederaTestnet.json`](contracts/deployments.hederaTestnet.json), [`deployments.ensv2Sepolia.json`](contracts/deployments.ensv2Sepolia.json), [`live-verification-proof.json`](contracts/live-verification-proof.json).
