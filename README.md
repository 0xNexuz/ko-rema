# Ko-Rema

> **An oracle can lie. A market can't.** Ko-Rema lends against the exit, not the price.

Ko-Rema is an AI lending agent on Hedera. You deposit a token as collateral and borrow USDC against it. Before lending, the agent checks what your collateral would **actually sell for right now** on SaucerSwap, and lends against that figure instead of trusting a quoted price.

**Live app:** [korema.vercel.app](https://korema.vercel.app) · **Repository:** [0xNexuz/ko-rema](https://github.com/0xNexuz/ko-rema) · **Agent status:** [ko-rema-agent.onrender.com/health](https://ko-rema-agent.onrender.com/health)

Built for [ETHGlobal Agentic Markets](https://ethglobal.com/events/agenticmarkets). Prize tracks: **Hedera, Smartest DeFi Agent** and **ENS, Best Integration of AI Agents with ENSv2**.

![Ko-Rema home page](docs/images/hero.jpg)

---

## The story behind it

On July 11, 2026, Bonzo Lend, the largest lending app on Hedera, lost about **$9 million**. The attacker deposited roughly 250 SAUCE tokens, worth about **$3**, then fed a fake price into the third-party price feed (the "oracle") that Bonzo relied on. For a moment the feed said those tokens were worth a fortune, and the attacker borrowed against that number ([The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960)).

Bonzo's own contracts worked exactly as designed. The flaw was the question they asked: *"what does the price feed say this is worth?"*

Ko-Rema asks a different question: *"if I had to sell this collateral right now, how much USDC would I really get?"* Nobody could have sold $3 of SAUCE for $9 million, so a lender that checks the exit would have refused the loan. We built that lender, then replayed the same attack against it on Hedera testnet. It refused the loan, paused the market, and logged why. The transactions are linked [below](#proof-it-works).

---

## How a loan works

1. **You ask.** Pick a collateral token (HBARX, HBAR or SAUCE), an amount, and how much USDC you want.
2. **The agent gets two numbers from two different places.** An oracle price that does not come from SaucerSwap (Coinbase and CoinGecko), and a real sell quote for your exact amount from SaucerSwap's `QuoterV2` contract on Hedera mainnet.
3. **It uses the lower one.** `collateral value = min(oracle value, exit quote)`. If the two disagree badly in either direction, that is treated as an attack: the loan is refused and the market is paused.
4. **It writes the decision down first.** The verdict and the reasoning go to a public, tamper-proof log on Hedera before any money moves.
5. **It acts.** The agent approves, downsizes or rejects the loan on-chain, then keeps watching the position. When the exit value gets close to the debt, the AI decides whether to wait, sell part of the collateral early, or liquidate it in a number of chunks it picks, and the agent carries that out.

![A live quote from the agent](docs/images/quote.jpg)

*A real quote from the live app: the borrower asked for $120 and the agent downsized it to $89.37, showing which of the two valuations it used.*

---

## How the agent decides

There are two layers. The AI chooses the strategy; fixed rules decide what it is allowed to do.

**1. Fixed safety rules** ([`agent/src/math/valuation.ts`](agent/src/math/valuation.ts)). Plain math, no AI. The agent cannot override these.

| Rule | Default |
|---|---|
| Collateral is worth the lower of oracle value and exit quote | always |
| Refuse and pause the market if the oracle and the real sell price differ (either way) by more than | 15% |
| Reopen the market once the two prices agree again (within half that gap) and no replay is running | automatic |
| Maximum loan-to-value, reduced as the exit gets worse | 70%, down to 35% |
| Never lend more than could be sold within this much slippage | 3% |
| Hard cap per loan | $500 testnet, $25 mainnet |

**2. AI decisions** ([`agent/src/adapters/strategyAgent.ts`](agent/src/adapters/strategyAgent.ts)). An LLM (GLM, Gemini or OpenAI) makes two kinds of decision, and fixed rules clamp both before anything runs.

- **New loans.** It reads the real quotes, the V3 order book (skew, spread, recent trades) and the open book, and can tighten the loan-to-value or lend less than the rules allow. It can never lend more.
- **Open loans.** When a loan's exit health drops below 1.15, it chooses: hold, sell up to half the collateral early, or liquidate in a number of chunks it picks. Below 1.0 liquidation is forced, and no chunk may be bigger than what sells inside the 3% slippage cap. The choice is posted to HCS, then executed on `LoanBook` ([`agent/src/loops/defense.ts`](agent/src/loops/defense.ts)).

The explanation you see is checked: if the model quotes any dollar figure or percentage the code did not compute, its text is replaced with one written from the computed numbers. If the model is down, the fixed rules decide alone and the app says so.

---

## Proof it works

Everything below ran on Hedera testnet and can be checked on HashScan.

| What happened | Result | Evidence |
|---|---|---|
| Normal loan: 2,000 HBARX for $60 USDC | Approved by the agent | [approval tx](https://hashscan.io/testnet/transaction/0xd8a84769ca454b86b6d788c388ba81355c5851d80195ed413b67b76ac2150f31) |
| Bonzo attack replay: 250 SAUCE, oracle spiked to an absurd price | Real sell value was $1.76. Loan **rejected**, SAUCE market **paused** | [attack attempt](https://hashscan.io/testnet/transaction/0x567e2116dc978d0c63b0f65f56854a002de9e4f774eb3faf40b815a8069f2bf3) · [logged reason](https://hashscan.io/testnet/topic/0.0.11742474) |
| Unhealthy loan: 1,000 HBARX, health fell to 0.868 | Sold in 2 chunks, **$0.00 bad debt** | [chunk 1](https://hashscan.io/testnet/transaction/0x5a575d06ff0981507af85696f93cac19225b568ee1831ad561f28da8fc26a621) · [chunk 2](https://hashscan.io/testnet/transaction/0x3e10b61201548d0b72b8d272e1efc1407205a84b683f15811128686612b3d801) |

**What is real and what is not.**

- Loans, the decision log and ENS records are real transactions on Hedera testnet and Ethereum Sepolia.
- Collateral and USDC on testnet are test tokens we deployed, because SaucerSwap's pools live on mainnet.
- Sell quotes are real: every quote is a `QuoterV2.quoteExactInput` call against SaucerSwap's mainnet pools ([`saucerswapV2.ts`](agent/src/adapters/saucerswapV2.ts)).
- On testnet, liquidations sell through a stand-in router. Before each chunk the agent sets that router to fill at the real mainnet quote for that exact chunk, so testnet fills match what SaucerSwap would pay.
- The fake oracle (`MockOracle`) plays the role of the feed Bonzo trusted. The agent only reads it for 15 minutes after the replay writes to it. The rest of the time the oracle is Coinbase and CoinGecko.

---

## Sponsor technology

### Hedera: Smartest DeFi Agent

| What the track asks for | Where Ko-Rema does it |
|---|---|
| An AI agent that decides on and executes a DeFi action on Hedera | The agent approves, rejects, pauses and liquidates loans through [`LoanBook.sol`](contracts/contracts/LoanBook.sol) on Hedera testnet. Only the agent can approve, reject and liquidate. See [Proof it works](#proof-it-works). |
| A README covering setup, architecture and how the agent decides | [Run it](#run-it), [the diagram](#for-developers) and [How the agent decides](#how-the-agent-decides). |
| *Extra:* reacts to live data | Every decision reads real `QuoterV2` quotes from SaucerSwap mainnet, the live V3 order book, and an independent price. |
| *Extra:* guardrails | The fixed safety rules, including a hard cap per loan, are enforced in code before every action. |
| *Extra:* useful decision audit trail on HCS | Each verdict and its reasoning is posted to **Hedera Consensus Service** before it is executed: [agent](https://hashscan.io/testnet/topic/0.0.11742470), [HBARX](https://hashscan.io/testnet/topic/0.0.11742471), [HBAR](https://hashscan.io/testnet/topic/0.0.11742472), [SAUCE](https://hashscan.io/testnet/topic/0.0.11742474). The app's Audit log page reads it back. |

Hedera pieces used:

- **Smart Contract Service** runs `LoanBook.sol`, which holds collateral and USDC.
- **Consensus Service (HCS)** is the audit log. The app's Audit log page reads it back.
- **Mirror Node** is where the app reads the log history from.
- **SaucerSwap**, Hedera's main exchange, is the price check: `QuoterV2` on mainnet prices every loan and every liquidation chunk.

### ENS: Best Integration of AI Agents with ENSv2

ENS gives the agent a public name and track record, and acts as the app's off switch.

| What the track asks for | Where Ko-Rema does it |
|---|---|
| ENS clearly improves the agent's identity or discoverability | **`agent.ko-rema.eth`** is the agent's public profile. Its text records hold its Hedera account, its log topic, loans underwritten, attacks blocked, bad debt and the AI model in use. The app finds the `LoanBook` contract address through each market's `loanbook` record; there is no address baked into the frontend. |
| Names registered on Sepolia or Mainnet, and they resolve | `ko-rema.eth` is registered through the ENSv2 `ETHRegistrar` on Sepolia ([register tx](https://sepolia.etherscan.io/tx/0x40631927100c3ba0ad7f68c2ddc2c3c838640b757db29edef846363f87756877)). It and `agent`, `hbarx`, `hbar`, `sauce` all resolve through the ENSv2 UniversalResolver (`0xeEeE…EeEe`). |
| Agents managed as a subtree of your namespace | `ko-rema.eth` has its own ENSv2 `UserRegistry` ([`0xec9E…a972`](https://sepolia.etherscan.io/address/0xec9E887938A8B5B085c00C0d2435754Fa1c5a972)) holding one subname for the agent and one per market. Each market name holds that market's live risk settings: haircut, maximum loan-to-value, capacity and status. |
| Enhanced Access Control to delegate specific records | The agent's key holds only `ROLE_SET_TEXT`. It can update those text records and nothing else; it cannot move the names or change addresses, and the admin can revoke it in one transaction. |
| A working live demo with no hard-coded values | [korema.vercel.app](https://korema.vercel.app) resolves these names in the browser through the UniversalResolver, by name only: no resolver or contract address is configured in the app ([`web/src/lib/ensv2.ts`](web/src/lib/ensv2.ts)). The agent also finds its resolver by name before writing. |

**The circuit breaker.** When the agent sets a market's `status` record to `paused`, the app disables borrowing for that market by reading ENS directly, even if our own server is down.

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
                                        ├─ SaucerSwap QuoterV2 (mainnet) + V3 book
                                        ├─ independent price (Coinbase, CoinGecko)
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
npm --workspace=agent run setup:ensv2          # deploy the resolver, grant the scoped ENS role, publish records
npm --workspace=agent run register:ensv2       # register ko-rema.eth and its subnames on ENSv2
npm run dev:agent                              # agent API on :4000
npm run dev:web                                # app on :3000
```

Demos, testnet only:

Or from the app: **Get test tokens** mints testnet collateral (plus a little testnet HBAR for gas) to your wallet, and **Replay the Bonzo attack** runs the attack live against the deployed agent.

```bash
npm --workspace=agent run demo:attack      # replay the Bonzo attack
npm --workspace=agent run demo:liquidate   # multi-chunk liquidation
```

### Deployed addresses

| | Address |
|---|---|
| `LoanBook.sol` (Hedera testnet) | [`0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7`](https://hashscan.io/testnet/contract/0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7) |
| `ko-rema.eth` subregistry, ENSv2 `UserRegistry` (Sepolia) | [`0xec9E887938A8B5B085c00C0d2435754Fa1c5a972`](https://sepolia.etherscan.io/address/0xec9E887938A8B5B085c00C0d2435754Fa1c5a972) |
| ENSv2 `PermissionedResolver` (Sepolia) | [`0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9`](https://sepolia.etherscan.io/address/0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9) |
| Agent ENS signer, `ROLE_SET_TEXT` only | `0x475679A5d556A62bd82C3c0a50945a5C4E3b13A4` |

Full manifests and every transaction hash: [`deployments.hederaTestnet.json`](contracts/deployments.hederaTestnet.json), [`deployments.ensv2Sepolia.json`](contracts/deployments.ensv2Sepolia.json), [`live-verification-proof.json`](contracts/live-verification-proof.json).
