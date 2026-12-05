import { loadConfig } from "../agent/src/config/env.js";
import { EnsV2Adapter } from "../agent/src/adapters/ensv2.js";
import { HcsPublisher } from "../agent/src/adapters/hcs.js";
import { MarketDataService } from "../agent/src/adapters/marketData.js";
import { OracleAdapter } from "../agent/src/adapters/oracle.js";
import { SaucerSwapV2Adapter } from "../agent/src/adapters/saucerswapV2.js";
import { SaucerSwapV3Adapter } from "../agent/src/adapters/saucerswapV3.js";
import { DefenseLoop } from "../agent/src/loops/defense.js";
import { LoanStore } from "../agent/src/loops/loanStore.js";

/**
 * Runs a live Loop 2 Defense & Chunked Liquidation cycle against real Hedera state,
 * live SaucerSwap V2/V3 quotes, live HCS logging, and live ENSv2 EAC risk publishing.
 *
 * Usage: npm --workspace=agent run demo:drain
 */
async function main() {
  const config = loadConfig();
  const hederaChainId = config.hederaNetwork === "mainnet" ? 295 : 296;
  const ensChainId = config.ensNetwork === "mainnet" ? 1 : 11155111;

  const v2 = new SaucerSwapV2Adapter(
    config.hederaRpcUrl,
    config.saucerSwapV2QuoterAddress,
    hederaChainId
  );
  const v3 = new SaucerSwapV3Adapter(config.saucerSwapV3OrderbookApi);
  const oracle = new OracleAdapter(
    config.hederaRpcUrl,
    config.mockOracleAddress,
    hederaChainId
  );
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
  const marketData = new MarketDataService(config, v2, v3, oracle);
  const loanStore = new LoanStore(config);
  const loop2 = new DefenseLoop(config, marketData, hcs, ens, loanStore);

  console.log(`[ko-rema] Running live Loop 2 defense cycle on Hedera ${config.hederaNetwork}...`);
  const report = await loop2.runCycle();
  console.log(JSON.stringify(report, null, 2));
  hcs.close();
}

main().catch((err) => {
  console.error("[ko-rema/defense-cycle] Failed:", err);
  process.exit(1);
});
