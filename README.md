# Ko-Rema

> **Every lender reads a price as a fact. Ko-Rema treats it as a claim.**

**Bonzo attack, replayed live on Hedera testnet:** a normal lender pays out $500 against 250 SAUCE. Ko-Rema pays $0, refuses the loan and pauses SAUCE, with its reason written to Hedera first.

**Why Hedera:** the $9M Bonzo hack happened on Hedera. Ko-Rema prices every loan against SaucerSwap's real exit and logs every decision to HCS before it acts.

Ko-Rema is an AI lending agent on Hedera. You deposit HBARX, HBAR or SAUCE and borrow USDC. Before it lends, and while your loan is open, the agent asks one question every lender skips: **is this price real?** It checks the exchanges, the real SaucerSwap sell quote for your exact size, and what it would cost someone to fake the price, then acts differently depending on the answer.

**[Watch the 3 minute demo](https://youtu.be/ggGbF9sY0zw)** · **[Try to fool it →](https://korema.vercel.app/lab)** Six attacks and market events, decided live by the agent next to what a naive lender does.

**Live app:** [korema.vercel.app](https://korema.vercel.app) · **Repository:** [0xNexuz/ko-rema](https://github.com/0xNexuz/ko-rema) · **Agent status:** [ko-rema-agent.onrender.com/health](https://ko-rema-agent.onrender.com/health)

Built for [ETHGlobal Agentic Markets](https://ethglobal.com/events/agenticmarkets). Prize tracks: **Hedera, Smartest DeFi Agent** and **ENS, Best Integration of AI Agents with ENSv2**. How I used AI to build it, and why the first five commits landed together: [AI_USAGE.md](AI_USAGE.md).

**For judges, no wallet needed:** [replay the Bonzo attack](https://korema.vercel.app) (one button on the home page) · [try to fool it in the Lab](https://korema.vercel.app/lab) · [the agent's ENS identity and rulebook](https://korema.vercel.app/agent) · [its decision log on HashScan](https://hashscan.io/testnet/topic/0.0.11742474)

**Check it from your terminal, no keys needed** (after `npm install`):

- `npm run verify` finds the agent from the name `agent.ko-rema.eth` alone, then asks it for a live quote.
- `npm run credit -- <wallet address>` reads any borrower's credit name on ENS. Your credit follows you by name: any lender can read it and price you from it, not only Ko-Rema.

For example, a borrower repaid loan #24 ([repay on HashScan](https://hashscan.io/testnet/transaction/0xf6ecb5b1567baf578f68e4a97a67900d39f9e5bbd8098c9e561cc3a92ffde26f)), and within a minute the agent moved them from `new` to `good` on [870083a9a3.borrowers.ko-rema.eth](https://sepolia.app.ens.domains/870083a9a3.borrowers.ko-rema.eth). Their next Ko-Rema loan gets 1.5% more loan to value, and `npm run credit` shows how any other lender could price them from the same name.

![Ko-Rema home page](docs/images/hero.jpg)

---

## The story behind it

On July 11, 2026, Bonzo Lend, the largest lending app on Hedera, lost about **$9 million**. The attacker deposited roughly 250 SAUCE tokens, worth about **$3**, then fed a fake price into the third-party price feed (the "oracle") that Bonzo relied on. For a moment the feed said those tokens were worth a fortune, and the attacker borrowed against that number ([The Block](https://www.theblock.co/news/defi/2026-07-11-hedera-lending-protocol-bonzo-lend-hit-for-9-million-after-supra-verifier-accepts-manipulated-price-update-407960)).

Bonzo's own contracts worked exactly as designed. The flaw was the question they asked: *"what does the price feed say this is worth?"*

Ko-Rema asks a different question: *"if I had to sell this collateral right now, how much USDC would I really get?"* Nobody could have sold $3 of SAUCE for $9 million, so a lender that checks the exit would have refused the loan. We built that lender, then replayed the same attack against it on Hedera testnet. It refused the loan, paused the market, and logged why. The transactions are linked [below](#proof-it-works).

---

## How it tells a real price from a fake one

| What is happening | The evidence | A naive lender | Ko-Rema |
|---|---|---|---|
| Fake oracle price (the Bonzo attack) | The oracle jumps, the pool and the exchanges don't | Lends against it, loses the loan | **Refuses and pauses the market** |
| Pumped SaucerSwap pool | The pool jumps, the exchanges don't | Lends against the pumped price | **Refuses and pauses the market** |
| Everything faked at once by a funded attacker | Every price agrees | Lends against it | **Lends only what is cheaper than faking the price.** It measures live what it would cost to push the pool and every exchange book far enough to profit (SAUCE: thousands of dollars; HBAR and HBARX: over $1M; the Lab shows today's number) and keeps total lending in the market under half of that |
| Pool dumped to force liquidations | The pool crashes 45%, the exchanges don't, the loan is still safe at the exchange price | Sells the collateral into the crash, handing it to the attacker cheap | **Holds.** The AI reads the raw evidence (pool vs exchanges, order book, recent trades) and classifies the move as a manufactured dump, a real move, or unsure. Holding is the safe default whenever the rulebook permits it (30 minutes, exchange health above 1.05, re-checked every 3 minutes), so the agent never sells into a suspected dump even if the AI is down; the AI can still choose to liquidate if it judges the move real |
| HBARX trades below what it redeems for | HBARX is 28% under its Stader redemption value on SaucerSwap, HBAR itself is flat | Sells the HBARX at the discount, the borrower eats it | **Holds.** HBARX has a second exit: Stader redeems it for HBAR in about a day. A discount to that is a depeg, not a loss |
| Real crash | Pool and exchanges fall together | Dumps everything at once | **Liquidates**, in as many chunks as live SaucerSwap depth requires to stay inside the 3% slippage cap (one if the pool can take it all) |

Each row is a button on the [Lab page](https://korema.vercel.app/lab): it takes today's live market, changes one thing, and runs the agent's real code and model. The first row also runs for real on Hedera testnet from the Borrow page.

---

## How a loan works

1. **You ask.** Pick a collateral token (HBARX, HBAR or SAUCE), an amount, and how much USDC you want.
2. **The agent gets two numbers from two different places.** An oracle price that does not read SaucerSwap at all: exchange spot prices (Coinbase and KuCoin for HBAR, Gate and MEXC for SAUCE) and, for HBARX, the HBAR price times Stader's published HBARX exchange rate, and a real sell quote for your exact amount from SaucerSwap's `QuoterV2` contract on Hedera mainnet.
3. **It uses the lower one.** `collateral value = min(oracle value, exit quote)`. If the two disagree badly in either direction, that is treated as an attack: the loan is refused and the market is paused.
4. **It writes the decision down first.** The verdict and the reasoning go to a public, tamper-proof log on Hedera before any money moves.
5. **It acts.** The agent approves, downsizes or rejects the loan on-chain, then keeps watching the position. When the exit value gets close to the debt, the AI decides whether to wait, sell part of the collateral early, or liquidate it in a number of chunks it picks, and the agent carries that out.

![A live quote from the agent](docs/images/quote.jpg)

*A real quote from the live app: the borrower asked for $120 and the agent downsized it to $89.37, showing which of the two valuations it used.*

---

## How the agent decides

There are two layers. The AI chooses the strategy; fixed rules decide what it is allowed to do.

**1. Fixed safety rules** ([`agent/src/math/valuation.ts`](agent/src/math/valuation.ts)). Plain math, no AI. The AI's proposals are clamped to these before any transaction is sent. They run inside the agent; on chain, `LoanBook` itself enforces the per-loan cap, that the loan never exceeds what was asked, and available liquidity.

| Rule | Default |
|---|---|
| Collateral is worth the lower of oracle value and exit quote | always |
| Refuse and pause the market if the oracle and the real sell price differ (either way) by more than | 15% |
| Reopen the market once the two prices agree again (within half that gap) and no replay is running | automatic |
| Maximum loan-to-value, reduced as the exit gets worse | 70%, down to 35% |
| Maximum loan-to-value is also capped so every loan opens with exit health of at least 1.25 (above the 1.15 point where the AI starts defending) | per market: HBARX 65.6%, HBAR 68%, SAUCE 62.4% |
| Liquidation capacity is shared: debt already open in a market counts against it | always |
| Total lending in a market stays under half the live cost to fake its price (pool + every exchange book the oracle reads) | always |
| The oracle takes the lowest exchange source, so an attacker has to push every book | always |
| May hold a loan below health 1 only if the pool is 15%+ below the exchanges, the exchange health is at least 1.05 and the hold has lasted under 30 minutes | from the rulebook |
| Never use an oracle price older than its limit | 2 min for exchange prices, 48 h for Stader's daily rate |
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
| A fresh wallet used the in-app faucet, then asked for $60 against 2,000 HBAR | Real sell quote $97.71 vs oracle $98.36. **Approved** by the agent 10 seconds later | [faucet mint](https://hashscan.io/testnet/transaction/0xd02d89633173887010a065a8064b1c273d161bfdef27adfe1fa287cb59429e27) · [request](https://hashscan.io/testnet/transaction/0x2162c0f0daf75b359cff6318ed247de7803edb75fd4af0090f0a391e634ac9d0) · [approval](https://hashscan.io/testnet/transaction/0xbeccacbd86ca1531cda33d763c822ffb36e9d8378af1c73ff9b2d1989d7532de) · [logged reason](https://hashscan.io/testnet/topic/0.0.11742472) |
| Bonzo attack replay from the app button: oracle pushed to an absurd SAUCE price, $500 asked against 250 SAUCE | Loan **rejected** 13 seconds later in this run (the AI call and Hedera confirmations usually make it 15 to 75 seconds), SAUCE market **paused**, `sauce.ko-rema.eth` set to `paused` | [oracle spike](https://hashscan.io/testnet/transaction/0x37bc2a2e2890bbd3f033a93aeba3b26afec79a78bf32c49ae62f1c9650a11a89) · [attack request](https://hashscan.io/testnet/transaction/0xc3a26929a86a1ecfcfe852bf7a783f0c4abef51998d5c02c4d1a68dc4b694ccd) · [reject](https://hashscan.io/testnet/transaction/0x6f2fce5d1266d6dc6c8154b03b387f4705eca74c6b5032d9f3d38d60bf626b44) · [pause](https://hashscan.io/testnet/transaction/0x16dc15a7534346cfe03664c6aa0ef73d982e2626e0f31007a12588f4155d1b5f) · [logged reason](https://hashscan.io/testnet/topic/0.0.11742474) |
| After a replay, the oracle and the real sell price agreed again | Market **reopened by the agent** on its own and logged why | [unpause](https://hashscan.io/testnet/transaction/0x5cbe4db6d88803925571a759776482460b3db049870d2347801db79fdbc2671b) |
| A SAUCE loan whose exit health was 1.138, inside the 1.15 warning band (it was opened at the full limit before the 1.25 opening health rule existed) | The AI chose a **partial unwind of 30%**: "Selling 30% collateral would repay $115.37 debt, improving health to 1.253." The agent re-quoted that exact chunk on SaucerSwap ($115.47) and sold it on chain | [loan approved](https://hashscan.io/testnet/transaction/0xe524b90cf7d99ff617c8bea73e6ff8cb7b71bf6eb089c22dc063f06831c52ff7) · [AI decision on HCS](https://hashscan.io/testnet/topic/0.0.11742474) · [unwind sale](https://hashscan.io/testnet/transaction/0x1b2d7c09e4a389c9d688b7c3a93443750569ac651f43ca2ad531d68c377a33ee) |
| Lab scenario "dumped pool" run on the deployed agent | The model chose **HOLD**: "The pool is 44.9% below exchange prices while exchange health is 1.250, indicating a manufactured dump." Logged as a simulation | [agent topic](https://hashscan.io/testnet/topic/0.0.11742470) (message 8) |

**How the testnet app matches mainnet.**

- Loans, the decision log and ENS records are real transactions on Hedera testnet and Ethereum Sepolia. The same code ran a real loan on mainnet (below).
- Collateral and USDC on testnet are test tokens, so anyone can try it for free. Every price behind them comes from mainnet.
- Sell quotes are real: every quote is a `QuoterV2.quoteExactInput` call against SaucerSwap's mainnet pools ([`saucerswapV2.ts`](agent/src/adapters/saucerswapV2.ts)).
- On testnet, liquidations sell through a stand-in router. Before each chunk the agent sets that router to fill at the real mainnet quote for that exact chunk, so testnet fills match what SaucerSwap would pay.
- The fake oracle (`MockOracle`) plays the role of the feed Bonzo trusted. The agent only reads it for 5 minutes after the replay writes to it. The rest of the time the oracle is the exchange prices above. If every exchange source is down, the agent falls back to the DefiLlama aggregate, which can include SaucerSwap volume, and says so in the price's source label.

---

## Live on Hedera Mainnet

The testnet app is where you try it. To prove the same code works with real money and the real SaucerSwap router, the agent ran one small loan end to end on **Hedera mainnet** (a few dollars, our own wallets). Every step below is a real mainnet transaction.

| Step | What happened | Proof |
|---|---|---|
| Agent buys its pool money | The agent swapped 55 HBAR for 2.83 USDC through the real SaucerSwap V2 router | [swap](https://hashscan.io/mainnet/transaction/0xc1d397e1cd2eb6732404cc846e77d3a0187d43a2222ac8642503d6bbeab140e4) |
| Contract | `LoanBook` deployed on mainnet with real USDC, a WHBAR market and the real SaucerSwap router | [`0x4FA25224F093D1887B029b6866f06CBE1226A459`](https://hashscan.io/mainnet/contract/0x4FA25224F093D1887B029b6866f06CBE1226A459) · [deploy](https://hashscan.io/mainnet/transaction/0xa2413264cad3d65f07ebd65a2512cab8e1b3336da1a47948a992e7137b40915d) |
| Pool | 2.4 USDC put in | [fund](https://hashscan.io/mainnet/transaction/0x066504b634b8bfb9d8e933fc2629832f765db8b007dad63590016af290db2f01) |
| Borrow | A fresh wallet wrapped 32 HBAR into WHBAR and asked for 1.50 USDC | [request](https://hashscan.io/mainnet/transaction/0x2a735aa8eb454ec86063f47684de69dba0690c1394271b9589698bc5ac7ae33c) |
| Agent decides | The agent's normal underwriting code (exchange prices, real QuoterV2 quote, GLM) logged its reason to a mainnet HCS topic first, then cut the loan to **1.18 USDC**: "Exit quote $1.63 is below oracle $1.64. Max safe loan $1.18 is below requested $1.50." | [decision](https://hashscan.io/mainnet/transaction/0xaec92d5064e4f62e5bf00c308b089121806103a66f2efb89acb014d67ef64a41) · [HCS topic 0.0.10978953](https://hashscan.io/mainnet/topic/0.0.10978953) |
| Agent defends | The defense loop checked the live loan (exit health about 1.18, above its 1.15 warning line) and correctly did nothing | (no transaction, by design) |
| Liquidation path | A manual check, not an AI decision: `LoanBook.liquidateChunk` sold 4 WHBAR of the collateral through the real SaucerSwap router, proving the contract's liquidation path works on mainnet | [sale](https://hashscan.io/mainnet/transaction/0x2409a40b1013d65e6c9362389cc2a55295deb5f0fb0bbbdbe4b9b949017219e1) |
| Repay | The borrower repaid the rest and got the remaining collateral back | [repay](https://hashscan.io/mainnet/transaction/0x2c1e025f2cf2e1af647ae91b4faa46e8051c54e6371a2bc5deee2bd8846d368f) |

For this run the loan was opened closer to the edge than the app allows (opening health target 1.12, base LTV 76%) so the defense loop would have a live loan to watch; the app itself uses 1.25. Script: [`scripts/mainnet-proof.ts`](scripts/mainnet-proof.ts), full record: [`contracts/deployments.hederaMainnet.json`](contracts/deployments.hederaMainnet.json).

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
| *Extra:* multiple agents coordinating | **Any agent on Hedera can call Ko-Rema over HCS-10 (OpenConvAI).** Ko-Rema is registered as an HCS-10 agent ([account 0.0.11753348](https://hashscan.io/testnet/account/0.0.11753348), inbound topic [0.0.11753351](https://hashscan.io/testnet/topic/0.0.11753351), HCS-11 profile on [0.0.11753421](https://hashscan.io/testnet/topic/0.0.11753421)). Another agent opens a connection and asks, in JSON or plain English: "what is 50000 SAUCE really worth?", "borrow 200 USDC against 50k SAUCE", "markets". Ko-Rema answers on Hedera with the real exit value, whether the price looks real, and what it would cost to fake. Treasury Bot, a second agent we run on its own Hedera account, did exactly that: [conversation on HashScan](https://hashscan.io/testnet/topic/0.0.11753613). Try it: `npm --workspace=agent run ask:korema`. |
| *Extra:* x402: pay per answer | **Any agent can buy a Ko-Rema answer with HBAR, no account and no API key.** `POST /x402/assess` (0.05 HBAR) and `POST /x402/quote` (0.1 HBAR) answer `402` with the price, the caller signs a Hedera transfer to the agent's own account (`0.0.11728381`) with the official Hedera `exact` scheme, and the x402.org facilitator settles it. The answer comes back with the settlement transaction. Real test payments: [assess](https://hashscan.io/testnet/transaction/0.0.9185802-1796517668-489630818), [quote](https://hashscan.io/testnet/transaction/0.0.9185802-1796517670-716071616). See [x402: pay per answer](#x402-pay-per-answer). |
| *Extra:* on-chain agent identity (ERC-8004 / HCS-14) | ERC-8004 agent [#439 on Hedera testnet](https://hashscan.io/testnet/transaction/0x8b542324415a10ee295c30e566ebe72e819784a1928b7b89b5ec1ce37b3ecf47), owned by the same key that signs every loan action; an HCS-14 UAID from the Hashgraph Online registry; both linked from `agent.ko-rema.eth` (ENSIP-25). |

Hedera pieces used:

- **Smart Contract Service** runs `LoanBook.sol`, which holds collateral and USDC.
- **Consensus Service (HCS)** is the audit log. The app's Audit log page reads it back.
- **Mirror Node** is where the app reads the log history from.
- **HCS-10 / HCS-11** let other agents find Ko-Rema and talk to it over consensus topics.
- **SaucerSwap**, Hedera's main exchange, is the price check: `QuoterV2` on mainnet prices every loan and every liquidation chunk.
- **x402 on Hedera** lets other agents pay per answer in HBAR, settled on Hedera testnet.

#### x402: pay per answer

Ko-Rema sells its two answers to other agents, one HBAR micro payment each. The price list is free at [`/x402`](https://ko-rema-agent.onrender.com/x402), and `agent.ko-rema.eth` points to it with an `agent-endpoint[x402]` text record, so an agent can find and pay Ko-Rema by name.

| Endpoint | Price | What you get |
|---|---|---|
| `POST /x402/assess` `{market, collateral}` | 0.05 HBAR | What the collateral is really worth: oracle value, the real SaucerSwap exit for that size, the gap, the manipulation flag and the cost to fake the price |
| `POST /x402/quote` `{market, collateral, usdc, borrower?}` | 0.1 HBAR | Approve, downsize or reject, the max USDC and the reason |

How it works: the first call returns `402` with a `PAYMENT-REQUIRED` header (Hedera testnet, `exact` scheme, asset `0.0.0` = HBAR, pay to `0.0.11728381`). The caller signs a `TransferTransaction` with `@x402/hedera` and calls again with `PAYMENT-SIGNATURE`. Ko-Rema verifies it with the [x402.org facilitator](https://x402.org/facilitator/supported), computes the answer, and only then settles, so nobody pays for an answer that could not be given. The response carries the answer plus the transaction id and its HashScan link. If the facilitator is down the paid routes say so in one sentence and everything else keeps working.

A second agent paying Ko-Rema from its own account (`0.0.11753534`), end to end:

```bash
npx tsx scripts/pay-korema.ts --live     # or --url http://localhost:4000
```

```text
[pay] without payment: HTTP 402, "This answer costs 0.05 HBAR. Pay with x402 to get it."
[pay] POST /x402/assess {"market":"hbarx","collateral":2000} -> HTTP 200
[pay]   2000 hbarx: oracle $158.60, real exit $157.29, divergence 68 bps, manipulation no, status active
[pay]   https://hashscan.io/testnet/transaction/0.0.9185802-1796517668-489630818
[pay] POST /x402/quote {"market":"hbarx","collateral":2000,"usdc":100} -> HTTP 200
[pay]   APPROVE: approved 100.00 of 100 USDC, max 103.22 (APPROVED_AT_REQUESTED_SIZE)
[pay]   https://hashscan.io/testnet/transaction/0.0.9185802-1796517670-716071616
```

Both payments: [0.05 HBAR for assess](https://hashscan.io/testnet/transaction/0.0.9185802-1796517668-489630818), [0.1 HBAR for quote](https://hashscan.io/testnet/transaction/0.0.9185802-1796517670-716071616). The [Developers page](https://korema.vercel.app/developers) shows every way to call the agent.

### ENS: Best Integration of AI Agents with ENSv2

ENS does four jobs here, and each one changes what the agent does.

All names live on ENSv2 on **Sepolia**. Open them there, not on the mainnet app: [agent.ko-rema.eth](https://sepolia.app.ens.domains/agent.ko-rema.eth), [policy.ko-rema.eth](https://sepolia.app.ens.domains/policy.ko-rema.eth), [sauce.ko-rema.eth](https://sepolia.app.ens.domains/sauce.ko-rema.eth), [borrowers.ko-rema.eth](https://sepolia.app.ens.domains/borrowers.ko-rema.eth).

1. **The agent's rulebook: `policy.ko-rema.eth`.** The agent's limits live in text records on a name with its **own resolver where the agent's key has no role at all**: max price gap, slippage cap, LTV range, minimum opening health, how long it may hold through a suspected dump, the attack cost safety factor, the per loan cap. The agent re-reads it every minute and applies it. Change a record and the agent's behaviour changes, with no redeploy. The access control proves the agent cannot rewrite its own rulebook (a `setText` from the agent key reverts with `EACUnauthorizedAccountRoles`). The agent applies these rules before it signs; on chain, `LoanBook` itself enforces the per loan cap, the asked amount and liquidity. Live: [`/api/policy`](https://ko-rema-agent.onrender.com/api/policy).
2. **Borrower credit names: `<address>.borrowers.ko-rema.eth`.** Your first approved loan gives you a name you own, under a separate `UserRegistry` where the agent holds only the registrar role. The agent writes your record there: loans repaid, loans liquidated, recent outcomes, tier. Your tier moves your LTV ceiling (strong +3%, good +1.5%, impaired -15%), and any lender on any chain can read it by name. Names are minted so you cannot transfer or repoint them, so the record cannot be faked.
3. **The agent's identity: `agent.ko-rema.eth`.** It resolves to the address that signs every loan action, carries ENSIP-26 `agent-context` and `agent-endpoint[...]` records (the app finds the agent's API through them), a live track record, and **ENSIP-25 links to its ERC-8004 registrations**: agent [#439 on Hedera testnet](https://hashscan.io/testnet/transaction/0x8b542324415a10ee295c30e566ebe72e819784a1928b7b89b5ec1ce37b3ecf47) and [#11902 on Sepolia](https://sepolia.etherscan.io/tx/0x874a4448a3f84a1d53fb18e0b9fbfdd2fadd7e9b1bb56c75305edec2d26df6a4).
4. **The public circuit breaker.** Each market name (`hbarx`, `hbar`, `sauce`) holds that market's live risk settings and `status`. When the agent pauses a market, anyone can see it by name, and the app stops borrowing even if our server is down.

**Found by name, used by name.** An outside agent needs only `agent.ko-rema.eth`. From ENS it learns which address signs Ko-Rema's actions, where its API and pay-per-answer endpoint are, and where its decisions are logged (`ko-rema.proof`, so the self-written counters can be recounted on Hedera), then asks it a question. Run it: `npm --workspace=agent run find:by-name`.

```text
Resolved agent.ko-rema.eth through the ENSv2 UniversalResolver:
  signs its actions with   0x40e37983b7A57Ae65bf3e5774D2Eeb226797f7aF
  API                      https://ko-rema-agent.onrender.com
  pay per answer (x402)    https://ko-rema-agent.onrender.com/x402
  decisions logged at      https://hashscan.io/testnet/topic/0.0.11742470
Asking it: what is 50000 SAUCE really worth, and can I borrow against it?
  exchange value      $407.00
  real SaucerSwap exit $399.39
  cost to fake price  $6,790
  verdict             APPROVE 100.00 USDC
```

**The agent can write only where its job is, and ENS enforces it.** Three PermissionedResolvers, all deployed through the ENSv2 VerifiableFactory. The main resolver serves agent.ko-rema.eth and the three market names; there the agent has no root role, only `ROLE_SET_TEXT` granted per record key (`grantSetterRoles`) for the twelve keys it publishes, so it cannot change the description, endpoints or ERC-8004 links even on its own name. A separate credit resolver serves every borrower credit name, and there the agent may write only the six credit keys. `ko-rema.eth`, `borrowers.ko-rema.eth` and the rulebook sit on an admin only resolver where the agent holds nothing. It cannot set addresses, grant itself roles or repoint any name. Every limit is checked with calls from the agent key and recorded under `scopedRolesProof` in [`deployments.ensv2Sepolia.json`](contracts/deployments.ensv2Sepolia.json).

See it all on the [Agent page](https://korema.vercel.app/agent), read in your browser straight from ENS.

| What the track asks for | Where Ko-Rema does it |
|---|---|
| ENS clearly improves the agent's identity or discoverability | **`agent.ko-rema.eth`** is the agent's identity. It resolves to the address that signs every `LoanBook` action (ETH coin type and Hedera testnet, ENSIP-11), carries ENSIP-26 records (`agent-context` says what the agent does and how to ask it for a quote; `agent-endpoint[web]`, `agent-endpoint[api]` and `agent-endpoint[x402]` for paid answers), and its text records keep a live track record: loans underwritten, attacks blocked, bad debt and the AI model in use. **The app finds the agent's API by reading `agent-endpoint[api]`**, so anyone with the name can reach the agent. The app finds the `LoanBook` contract address through each market's `loanbook` record; there is no address baked into the frontend. |
| Names registered on Sepolia or Mainnet, and they resolve | `ko-rema.eth` is registered through the ENSv2 `ETHRegistrar` on Sepolia ([register tx](https://sepolia.etherscan.io/tx/0x40631927100c3ba0ad7f68c2ddc2c3c838640b757db29edef846363f87756877)). It and `agent`, `hbarx`, `hbar`, `sauce` all resolve through the ENSv2 UniversalResolver (`0xeEeE…EeEe`). |
| Agents managed as a subtree of your namespace | `ko-rema.eth` has its own ENSv2 `UserRegistry` ([`0xec9E…a972`](https://sepolia.etherscan.io/address/0xec9E887938A8B5B085c00C0d2435754Fa1c5a972)) holding the agent, one name per market desk, the rulebook, and `borrowers.ko-rema.eth`, which has its own `UserRegistry` ([`0x21cd…1167`](https://sepolia.etherscan.io/address/0x21cdAe51Cb45a773199956c4AcC4653179d01167)) of borrower credit names the agent mints at runtime. |
| Enhanced Access Control to delegate specific records | Three scoped grants, each proven on chain: the agent key holds only `ROLE_SET_TEXT` on the main resolver (it cannot change addresses or move names); **no role at all** on the rulebook's resolver (it cannot edit its own limits); only the registrar role on the borrowers registry (it can mint credit names, nothing else). The admin can revoke any of them in one transaction. |
| A working live demo with no hard-coded values | [korema.vercel.app](https://korema.vercel.app) resolves these names in the browser through the UniversalResolver, by name only: no resolver or contract address is configured in the app ([`web/src/lib/ensv2.ts`](web/src/lib/ensv2.ts)). The agent also finds its resolver by name before writing. |

**The circuit breaker.** When the agent sets a market's `status` record to `paused`, the app disables borrowing for that market by reading ENS directly (re-read every 10 seconds), even if our own server is down. The contract's own pause flag is what finally blocks a loan on chain; ENS makes that state public and readable by name.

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
| `web/` | Next.js app: Borrow, Positions, Markets, Audit log, Developers |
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
npm --workspace=agent run set:agent-identity   # addr + ENSIP-26 records on agent.ko-rema.eth
npm run dev:agent                              # agent API on :4000
npm run dev:web                                # app on :3000
```

Demos, testnet only:

Or from the app: **Get test tokens** mints testnet collateral (plus a little testnet HBAR for gas) to your wallet, and **Replay the Bonzo attack** runs the attack live against the deployed agent.

```bash
npm --workspace=agent run demo:attack      # replay the Bonzo attack
npm --workspace=agent run demo:liquidate   # scripted walkthrough of the chunked liquidation contract path (fixed sizes; the live agent picks its own)
```

### Deployed addresses

| | Address |
|---|---|
| `LoanBook.sol` (Hedera testnet) | [`0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7`](https://hashscan.io/testnet/contract/0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7) |
| `ko-rema.eth` subregistry, ENSv2 `UserRegistry` (Sepolia) | [`0xec9E887938A8B5B085c00C0d2435754Fa1c5a972`](https://sepolia.etherscan.io/address/0xec9E887938A8B5B085c00C0d2435754Fa1c5a972) |
| ENSv2 `PermissionedResolver` (Sepolia) | [`0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9`](https://sepolia.etherscan.io/address/0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9) |
| Agent ENS signer, `ROLE_SET_TEXT` only | `0x475679A5d556A62bd82C3c0a50945a5C4E3b13A4` |

Full manifests and every transaction hash: [`deployments.hederaTestnet.json`](contracts/deployments.hederaTestnet.json), [`deployments.ensv2Sepolia.json`](contracts/deployments.ensv2Sepolia.json), [`live-verification-proof.json`](contracts/live-verification-proof.json).
