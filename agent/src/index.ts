import { HEDERA_MAINNET_CONTRACTS } from "@ko-rema/shared";
import { loadConfig } from "./config/env.js";
import { EnsV2Adapter } from "./adapters/ensv2.js";
import { HcsPublisher } from "./adapters/hcs.js";
import { MarketDataService } from "./adapters/marketData.js";
import { MirrorNodeAdapter } from "./adapters/mirrorNode.js";
import { OracleAdapter } from "./adapters/oracle.js";
import { SaucerSwapV2Adapter } from "./adapters/saucerswapV2.js";
import { AttackCostService } from "./adapters/attackCost.js";
import { SaucerSwapV3Adapter } from "./adapters/saucerswapV3.js";
import { StrategyAgent } from "./adapters/strategyAgent.js";
import { createApiServer } from "./api/server.js";
import { ScenarioLab } from "./scenarios/scenarioLab.js";
import { computeExitQuote } from "./math/valuation.js";
import { KoRemaPolicy } from "./adapters/policy.js";
import { DefenseLoop } from "./loops/defense.js";
import { LoanStore } from "./loops/loanStore.js";
import { UnderwritingLoop } from "./loops/underwrite.js";
import { startHcs10FromEnv } from "./hcs10/index.js";

async function main() {
  const config = loadConfig();
  const hederaChainId = config.hederaNetwork === "mainnet" ? 295 : 296;
  const ensChainId = config.ensNetwork === "mainnet" ? 1 : 11155111;

  const v2 = new SaucerSwapV2Adapter(
    HEDERA_MAINNET_CONTRACTS.rpcUrl,
    config.saucerSwapV2QuoterAddress,
    295
  );
  const v3 = new SaucerSwapV3Adapter(HEDERA_MAINNET_CONTRACTS.saucerSwapV3OrderbookApi);
  const oracle = new OracleAdapter(
    config.hederaRpcUrl,
    config.mockOracleAddress,
    hederaChainId
  );
  const mirror = new MirrorNodeAdapter(config.hederaMirrorUrl);
  const hcs = new HcsPublisher(
    config.hederaNetwork,
    config.hederaAccountId,
    config.hederaPrivateKey
  );
  const ens = new EnsV2Adapter({
    rpcUrl: config.ensRpcUrl,
    chainId: ensChainId,
    universalResolverAddress: config.ensUniversalResolverAddress,
    permissionedResolverAddress: config.ensPermissionedResolverAddress,
    creditResolverAddress: config.ensCreditResolverAddress,
    agentPrivateKey: config.ensAgentPrivateKey,
  });
  const strategyAgent = new StrategyAgent(config);
  const loanStore = new LoanStore(config);
  const attackCost = new AttackCostService(v2);
  const marketData = new MarketDataService(config, v2, v3, oracle, loanStore, attackCost);

  const underwriteLoop = new UnderwritingLoop(
    config,
    marketData,
    hcs,
    ens,
    strategyAgent,
    loanStore
  );
  const defenseLoop = new DefenseLoop(config, marketData, hcs, ens, loanStore, strategyAgent);

  underwriteLoop.start();
  defenseLoop.start();

  // The agent's rulebook lives on policy.ko-rema.eth, a name its own key cannot write.
  // Re-read every minute: change a record and the agent's limits change, no redeploy.
  let currentPolicy: KoRemaPolicy | null = null;
  const applyPolicy = async () => {
    const p = await ens.readPolicy();
    currentPolicy = p;
    config.risk.maxDivergenceBps = p.maxDivergenceBps;
    config.risk.maxSlippageBps = p.maxSlippageBps;
    config.risk.baseLtvBps = p.baseLtvBps;
    config.risk.minLtvBps = p.minLtvBps;
    config.risk.minOpeningHealth = p.minOpeningHealth;
    config.risk.attackCostSafetyFactor = p.attackCostSafetyFactor;
    for (const m of Object.values(config.markets)) {
      m.hardCapUsdc = config.hederaNetwork === "mainnet" ? Math.min(25, p.perLoanCapUsdc) : p.perLoanCapUsdc;
    }
    defenseLoop.setPolicyOverrides({
      maxHoldMinutes: p.maxHoldMinutes,
      holdMinCexHealth: p.holdMinCexHealth,
      maxDivergenceBps: p.maxDivergenceBps,
    });
  };
  await applyPolicy().catch((err) => console.error("[ko-rema] rulebook read failed, using defaults:", err));
  setInterval(() => applyPolicy().catch((err) => console.error("[ko-rema] rulebook refresh failed:", err)), 60_000);

  const scenarioLab = new ScenarioLab(config, marketData, strategyAgent, hcs, () => defenseLoop.holdPolicy());

  // Warm the market caches (quotes, attack cost) so the first visitor does not wait.
  for (const k of ["hbarx", "hbar", "sauce"] as const) {
    marketData.loadMarketState(k).catch((err) => console.error(`[ko-rema] warmup ${k} failed:`, err));
  }

  // "What is this really worth / is this price real?" Same evidence the lab uses, no model call.
  // Shared by the HCS-10 brain and the paid x402 endpoint.
  const assess = async (market: "hbarx" | "hbar" | "sauce", collateral?: number) => {
    const size = collateral ?? (market === "sauce" ? 10_000 : 1_000);
    const st = await marketData.loadMarketState(market, [size]);
    const exitQuote = computeExitQuote(st.quoteV2AtSize, st.v3Bids, size, st.v2RouteDescription);
    const spotDivergenceBps = st.snapshot.spotDivergenceBps;
    return {
      market,
      collateralAmount: size,
      oraclePriceUsd: st.oraclePriceUsd,
      oracleSource: st.oracleSource,
      exitQuote,
      spotDivergenceBps,
      manipulationFlagged: spotDivergenceBps > config.risk.maxDivergenceBps || st.oracleReplayActive,
      attackCostUsd: st.attackCost?.totalCostUsd,
      attackTargetRisePct: st.attackCost?.targetRisePct,
      marketStatus: st.snapshot.status,
    };
  };

  const app = createApiServer({
    config,
    marketData,
    hcs,
    mirror,
    ens,
    strategyAgent,
    loanStore,
    underwriteLoop,
    defenseLoop,
    scenarioLab,
    getPolicy: () => currentPolicy,
    assess,
  });

  app.listen(config.apiPort, () => {
    console.log(
      `[ko-rema] Autonomous agent & API listening on http://localhost:${config.apiPort} (${config.hederaNetwork}, ENS: ${config.ensRootDomain})`
    );
  });

  // HCS-10 (OpenConvAI): any Hedera agent can connect and ask Ko-Rema questions.
  // Non-blocking and never throws, so the agent boots even without HCS10_* env.
  void startHcs10FromEnv({
    quote: (market, collateral, usdc) => underwriteLoop.quoteRequest(market, collateral, usdc),
    markets: async () => {
      const keys = ["hbarx", "hbar", "sauce"] as const;
      const states = await Promise.allSettled(keys.map((k) => marketData.loadMarketState(k)));
      return states.flatMap((s) => (s.status === "fulfilled" ? [s.value.snapshot] : []));
    },
    assess,
  }).catch(() => undefined);
}

main().catch((err) => {
  console.error("[ko-rema] Fatal startup error:", err);
  process.exit(1);
});
