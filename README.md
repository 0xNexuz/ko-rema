# Ko-Rema

> *An oracle can lie, a market can't — Ko-Rema lends against the exit, not the price.*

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

### Hedera Testnet (Live)
- **`LoanBook.sol`:** [`0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7`](https://hashscan.io/testnet/contract/0xb63C3a8103E3a28bc74E030868b440Ffc3328Df7) (Entity `0.0.11742590`)
- **`MockOracle.sol` (Testnet Exploit Replay Only):** [`0x0f7E50a59FF4DCEA4939e56852AAb6B61a26474C`](https://hashscan.io/testnet/contract/0x0f7E50a59FF4DCEA4939e56852AAb6B61a26474C)
- **HCS Topics:**
  - `agent.ko-rema.eth`: [`0.0.11742470`](https://hashscan.io/testnet/topic/0.0.11742470)
  - `hbarx.ko-rema.eth`: [`0.0.11742471`](https://hashscan.io/testnet/topic/0.0.11742471)
  - `hbar.ko-rema.eth`: [`0.0.11742472`](https://hashscan.io/testnet/topic/0.0.11742472)
  - `sauce.ko-rema.eth`: [`0.0.11742474`](https://hashscan.io/testnet/topic/0.0.11742474)
- **Full Manifest:** [`contracts/deployments.hederaTestnet.json`](contracts/deployments.hederaTestnet.json)

### Hedera Mainnet & ENSv2
- **Hedera Mainnet `LoanBook`:** Pending mainnet deployment
- **ENSv2 (`ko-rema.eth` on Sepolia):** Pending Sepolia ETH funding for `setup:ensv2`
