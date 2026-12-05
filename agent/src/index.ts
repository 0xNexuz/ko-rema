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
import { DefenseLoop } from "./loops/defense.js";
import { LoanStore } from "./loops/loanStore.js";
import { UnderwritingLoop } from "./loops/underwrite.js";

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

  const scenarioLab = new ScenarioLab(config, marketData, strategyAgent, hcs, () => defenseLoop.holdPolicy());

  // Warm the market caches (quotes, attack cost) so the first visitor does not wait.
  for (const k of ["hbarx", "hbar", "sauce"] as const) {
    marketData.loadMarketState(k).catch((err) => console.error(`[ko-rema] warmup ${k} failed:`, err));
  }

  const app = createApiServer({
    config,
    marketData,
    hcs,
    mirror,
    ens,
    strategyAgent,
    loanStore,
    underwriteLoop,
    scenarioLab,
  });

  app.listen(config.apiPort, () => {
    console.log(
      `[ko-rema] Autonomous agent & API listening on http://localhost:${config.apiPort} (${config.hederaNetwork}, ENS: ${config.ensRootDomain})`
    );
  });
}

main().catch((err) => {
  console.error("[ko-rema] Fatal startup error:", err);
  process.exit(1);
});
