# Ko-Rema

> *An oracle can lie, a market can't — Ko-Rema lends against the exit, not the price.*

**Live App:** https://korema.vercel.app/  
**Repository:** https://github.com/0xNexuz/ko-rema

**Ko-Rema** is an autonomous exit-priced lending agent on Hedera built for ETHGlobal Agentic Markets (**Hedera Smartest DeFi Agent** + **ENSv2**). It lends USDC against HBARX, HBAR, and SAUCE collateral valued strictly at live executable SaucerSwap liquidity (`min(oracle price, SaucerSwap V2 QuoterV2 + V3 Orderbook exit quote)`), gives an AI strategy brain decision authority strictly inside deterministic safety guardrails, anchors every action to Hedera Consensus Service (HCS), and uses ENSv2 + Enhanced Access Control (EAC) as the load-bearing identity, discovery, and circuit-breaker layer.

---

## Architecture

```text
HashPack / Hedera EVM Wallet ──► Next.js App (web/) ──► LoanBook.sol (Hedera HSCS / HTS)
       │                                │                       ▲
       │                                │ Direct ENSv2 resolve  │ approveLoan / rejectLoan /
       │                                ▼ (circuit-breaker gate)│ pauseMarket / liquidateChunk
       │                   ENSv2 UniversalResolverV2            │ (agent-only)
       │                   ├─ agent.ko-rema.eth (identity/stats)│
       │                   ├─ hbarx.ko-rema.eth (live risk)     │
       │                   ├─ hbar.ko-rema.eth  (live risk)     │
       │                   └─ sauce.ko-rema.eth (live risk)     │
       │                                ▲ (EAC: ROLE_SET_TEXT)  │
       └─────────────────── Autonomous Risk & Strategy Agent (agent/)
                              ├── AI Strategy Brain (Gemini / OpenAI) bounded by Deterministic Guardrails
                              ├── SaucerSwap V2 QuoterV2 (0.0.3949424) → calibrated live AMM curves
                              ├── SaucerSwap V3 Orderbook API          → bids/asks skew, spread & trade velocity
                              ├── Oracle Adapter                       → Pyth Hermes / Stader / SaucerSwap (MockOracle testnet replay only)
                              ├── Hedera Mirror Node                   → live HCS & contract telemetry
                              └── Hedera Consensus Service (HCS)       → pre-execution immutable decision log
```

### AI Strategy Brain + Deterministic Safety Guardrails
- **Deterministic Guardrail (`agent/src/math/valuation.ts` & `verifyAndClampStrategy`):** Non-negotiable invariants enforce `collateralValue = min(oracle, live exit quote)`, spot oracle-vs-exit manipulation detection, slippage-bounded liquidation capacity, and per-loan hard caps.
- **Autonomous AI Strategy Authority (`agent/src/adapters/strategyAgent.ts`):** Within those hard bounds, the LLM synthesizes live SaucerSwap V2 depth, V3 orderbook bid/ask skew, spread, recent trade velocity, oracle drift, and book concentration to actively choose strategy (`APPROVE`, `PROACTIVE_TIGHTEN_LTV`, `DOWNSIZE_APPROVE`, `PREEMPTIVE_PARTIAL_UNWIND`, `ROUTE_V2_V3_SPLIT`, or `CIRCUIT_BREAKER_PAUSE`). Any unsafe proposal is clamped by the deterministic verifier.

### Load-Bearing ENSv2 + Enhanced Access Control (EAC)
- **Agent Identity (`agent.ko-rema.eth`):** Stores `hederaAccount`, `hcsTopic`, `loansUnderwritten`, `attacksBlocked`, `badDebtUsdc`, and `strategyModel`.
- **Market Discovery & Safety (`hbarx.ko-rema.eth`, `hbar.ko-rema.eth`, `sauce.ko-rema.eth`):** Store `loanbook`, `hcsTopic`, `haircut`, `maxLTV`, `capacity`, and `status`.
- **EAC Permission Boundary:** The admin wallet grants the agent signer **only** `ROLE_SET_TEXT` on `PermissionedResolver`. The agent cannot transfer subnames or modify ownership/address records, and the admin can revoke its role in one transaction.
- **Frontend ENSv2 Circuit Breaker:** `web/src/lib/ensv2.ts` resolves market subnames directly via `UniversalResolverV2` (`0xeEeEEEeE14D718C2B47D9923Deab1335E144EeEe`). When the agent flips `status=paused` on ENSv2, the UI immediately blocks borrowing directly from ENSv2 without relying on a centralized backend.

---

## Repository Structure

| Directory | Purpose |
|---|---|
| `contracts/` | `LoanBook.sol` (Hedera HSCS + HTS `0x167` precompile + SaucerSwap V2 router hook), testnet mocks (`MockOracle` strictly for exploit replay), Hardhat test suite, and deployment script |
| `agent/` | Autonomous TypeScript agent: deterministic valuation & guardrail verifier, AI strategy engine, live SaucerSwap V2/V3 adapters, Oracle, HCS publisher, ENSv2 EAC adapter, Loop 1, Loop 2, and REST API |
| `web/` | Next.js + Tailwind frontend (`Borrow`, `Positions`, `Markets & ENSv2 Identity`, `HCS Audit Log`) with direct client-side ENSv2 resolution and HashPack/Hedera EVM wallet execution |
| `scripts/` | Live operational & testnet replay scripts (`setup-hcs.ts`, `setup-ensv2.ts`, `replay-bonzo-attack.ts`, `simulate-depth-drain.ts`) |
| `shared/` | Verified Hedera mainnet/testnet & ENSv2 Sepolia constants, shared TypeScript types, and ABIs |

---

## Quick Start

```bash
# 1. Install dependencies across workspaces
npm install

# 2. Configure live credentials
cp .env.example .env

# 3. Build shared package & run local Solidity + Risk/Guardrail unit tests
npm run build:shared
npm test
```

### Live Setup & Execution

```bash
# 1. Provision live HCS topics (agent + hbarx + hbar + sauce)
npm --workspace=agent run setup:hcs

# 2. Deploy LoanBook to Hedera Testnet or Mainnet
npm --workspace=contracts run deploy:testnet
npm --workspace=contracts run deploy:mainnet

# 3. Grant scoped ENSv2 EAC role & publish initial agent + market records
npm --workspace=agent run setup:ensv2

# 4. Run Autonomous Agent (port 4000) & Next.js Frontend (port 3000)
npm run dev:agent
npm run dev:web
```

### Testnet Exploit Replay (July 11, 2026 Bonzo Finance Vector)

```bash
# Hedera Testnet ONLY (uses deployed MockOracle to reproduce the 250 SAUCE -> 1e30 oracle spike):
# Ko-Rema checks real exit liquidity (~$3), refuses borrow on-chain, pauses SAUCE market,
# logs proof to live HCS, and flips sauce.ko-rema.eth status=paused on ENSv2.
npm --workspace=agent run demo:attack
```

---

## Live On-Chain Deployments & Verification Links

### Hedera Testnet (Live Contracts, Loans & Exploit Defense)
- **`LoanBook.sol`:** [`0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7`](https://hashscan.io/testnet/contract/0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7) (Entity `0.0.11742590`)
- **`MockOracle.sol` *(Testnet Exploit Replay Only)*:** [`0x0f7E50a59FF4DCEA4939e56852AAb6B61a26474C`](https://hashscan.io/testnet/contract/0x0f7E50a59FF4DCEA4939e56852AAb6B61a26474C)
- **Liquidity Funded (`2,000 tUSDC`):** [`0x287577fb7f476a84866d3f82589c3e5f1ef0167f0dfafc8b3c30189bb412b0fe`](https://hashscan.io/testnet/transaction/0x287577fb7f476a84866d3f82589c3e5f1ef0167f0dfafc8b3c30189bb412b0fe)
- **Live Underwritten Loan #1 (`2,000 tHBARX → $60 tUSDC`, GLM AI Strategy + Guardrail):**
  - Request: [`0xb4b75bfd56bbf2218516a63092b841e970516d80e5636bcff88c75fa5f933ea3`](https://hashscan.io/testnet/transaction/0xb4b75bfd56bbf2218516a63092b841e970516d80e5636bcff88c75fa5f933ea3)
  - Agent Approval (`hcsRef: 0.0.11742471#1`): [`0xd8a84769ca454b86b6d788c388ba81355c5851d80195ed413b67b76ac2150f31`](https://hashscan.io/testnet/transaction/0xd8a84769ca454b86b6d788c388ba81355c5851d80195ed413b67b76ac2150f31)
- **Live July 11, 2026 Bonzo Finance Exploit Replay (`250 tSAUCE`, `1e30` Oracle Spike Refused & Paused):**
  - Testnet `MockOracle` `1e30` Spike: [`0x515a7221ae798ae74a3dc809a95e1728907b5748e8eda0d0b123f0a2f2c77891`](https://hashscan.io/testnet/transaction/0x515a7221ae798ae74a3dc809a95e1728907b5748e8eda0d0b123f0a2f2c77891)
  - Exploit Borrow Attempt (`Loan #2`): [`0x567e2116dc978d0c63b0f65f56854a002de9e4f774eb3faf40b815a8069f2bf3`](https://hashscan.io/testnet/transaction/0x567e2116dc978d0c63b0f65f56854a002de9e4f774eb3faf40b815a8069f2bf3)
  - Live HCS Circuit-Breaker Proof: [`0.0.11742474#1`](https://hashscan.io/testnet/topic/0.0.11742474) (`exitQuoteUsdc: $1.7568` vs `oracleValueUsdc: 2.5e24` → `Loan #2 REJECTED`, `SAUCE` market paused on-chain)
- **Live Multi-Chunk Liquidation Proof (`Loan #3`, `1,000 tHBARX → $40 tUSDC`, Exit Health `0.868 → LIQUIDATED`, `$0.00` Bad Debt):**
  - Request & Approval (`0.0.11742471#4`): [`0xb7b2c3c8...`](https://hashscan.io/testnet/transaction/0xb7b2c3c81c12a1ef0b1e0523f8e49c2ea6b1bada91a33185e5cc01890bc84b65) / [`0xd544c470...`](https://hashscan.io/testnet/transaction/0xd544c470f5c2fc971ef51528a008ebd0f2e0c03ee9de5bedb26d4489234a6c10)
  - HCS `HEALTH_WARNING`: [`0.0.11742471#5`](https://hashscan.io/testnet/topic/0.0.11742471)
  - Chunk 1/2 (`600 tHBARX`, `0.0.11742471#6`, remaining debt `$14.59`): [`0x5a575d06...`](https://hashscan.io/testnet/transaction/0x5a575d06ff0981507af85696f93cac19225b568ee1831ad561f28da8fc26a621)
  - Chunk 2/2 (`400 tHBARX`, `0.0.11742471#7`, debt `$0.00`, `LIQUIDATED`): [`0x3e10b612...`](https://hashscan.io/testnet/transaction/0x3e10b61201548d0b72b8d272e1efc1407205a84b683f15811128686612b3d801)
- **Live HCS Audit Topics:**
  - `agent.ko-rema.eth`: [`0.0.11742470`](https://hashscan.io/testnet/topic/0.0.11742470)
  - `hbarx.ko-rema.eth`: [`0.0.11742471`](https://hashscan.io/testnet/topic/0.0.11742471)
  - `hbar.ko-rema.eth`: [`0.0.11742472`](https://hashscan.io/testnet/topic/0.0.11742472)
  - `sauce.ko-rema.eth`: [`0.0.11742474`](https://hashscan.io/testnet/topic/0.0.11742474)

### Ethereum Sepolia ENSv2 + Enhanced Access Control (Live)
- **Canonical `VerifiableFactory`:** [`0xDa70306C98E97eCe36F997a21368e53298572991`](https://sepolia.etherscan.io/address/0xDa70306C98E97eCe36F997a21368e53298572991)
- **Canonical `PermissionedResolver` Implementation:** [`0x115eb53F0c60696633855F90b138178Fb40b2b2C`](https://sepolia.etherscan.io/address/0x115eb53F0c60696633855F90b138178Fb40b2b2C)
- **Ko-Rema `PermissionedResolver` Proxy:** [`0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9`](https://sepolia.etherscan.io/address/0xFA186074fB0A05e89E812e87a9284aDb1ACA99E9) (deploy tx [`0x51e9c65a...`](https://sepolia.etherscan.io/tx/0x51e9c65a29398d8a5792de107b1c6b0d6ae458cf3963a842ee9974a177f0cb29))
- **EAC Permission Boundary Verified On-Chain:** Agent signer `0x475679A5d556A62bd82C3c0a50945a5C4E3b13A4` holds **ONLY `ROLE_SET_TEXT` (`16`)** — `setAddress()` reverts on-chain.
- **Live Scoped Agent ENSv2 Updates:**
  - `agent.ko-rema.eth` (`loansUnderwritten=1`, `attacksBlocked=1`, `badDebtUsdc=0.00`): [`0x6dd0911a...`](https://sepolia.etherscan.io/tx/0x6dd0911a987ee3e594a2b9ad055741d2825bea26135a7a63462c212ac56cf673)
  - `hbarx.ko-rema.eth` (`capacity=$6,694`, `maxLTV=70.0%`, `status=active`): [`0x33f1b279...`](https://sepolia.etherscan.io/tx/0x33f1b279ef3d016335e35fd40a4cdfd5ec16792305fcb6cea2776487eb75deb6)
  - `hbar.ko-rema.eth` (`capacity=$6,693`, `maxLTV=70.0%`, `status=active`): [`0xa06cb68b...`](https://sepolia.etherscan.io/tx/0xa06cb68b669db9885d80dc4dbe9e742ac162aa446fb1b7b943fac47dae464bcd)
  - `sauce.ko-rema.eth` (`haircut=100.00%`, `maxLTV=0%`, `status=paused` — directly gates UI): [`0x372525bd...`](https://sepolia.etherscan.io/tx/0x372525bde29b9fbc75783d8bbe959ac59df4a73040a58a82c8fb445106e9eb0d)
- **Full Manifests:** [`contracts/deployments.hederaTestnet.json`](contracts/deployments.hederaTestnet.json), [`contracts/deployments.ensv2Sepolia.json`](contracts/deployments.ensv2Sepolia.json), [`contracts/live-verification-proof.json`](contracts/live-verification-proof.json)
