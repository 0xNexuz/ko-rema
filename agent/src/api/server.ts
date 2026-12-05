import express from "express";
import cors from "cors";
import { MarketKey } from "@ko-rema/shared";
import { AgentConfig } from "../config/env.js";
import { EnsV2Adapter } from "../adapters/ensv2.js";
import { HcsPublisher } from "../adapters/hcs.js";
import { MarketDataService } from "../adapters/marketData.js";
import { MirrorNodeAdapter } from "../adapters/mirrorNode.js";
import { StrategyAgent } from "../adapters/strategyAgent.js";
import { computeExitQuote } from "../math/valuation.js";
import { LoanStore } from "../loops/loanStore.js";
import { UnderwritingLoop } from "../loops/underwrite.js";

function parseMarketKey(raw: unknown): MarketKey {
  if (raw === "hbar" || raw === "sauce") return raw;
  return "hbarx";
}

export function createApiServer(deps: {
  config: AgentConfig;
  marketData: MarketDataService;
  hcs: HcsPublisher;
  mirror: MirrorNodeAdapter;
  ens: EnsV2Adapter;
  strategyAgent: StrategyAgent;
  loanStore: LoanStore;
  underwriteLoop: UnderwritingLoop;
}) {
  const app = express();
  app.use(cors());
  app.use(express.json());

  app.get("/health", (_req, res) => {
    res.json({
      service: "ko-rema-agent",
      network: deps.config.hederaNetwork,
      ensRoot: deps.config.ensRootDomain,
      agentEnsName: deps.config.agentEnsName,
      readiness: {
        hcsConfigured: deps.hcs.isConfigured(),
        ensWritable: deps.ens.isWritable(),
        loanBookReadable: deps.loanStore.isReadable(),
        loanBookWritable: deps.loanStore.isWritable(),
        aiStrategyConfigured: deps.strategyAgent.isConfigured(),
      },
      timestamp: new Date().toISOString(),
    });
  });

  app.get("/api/markets", async (_req, res) => {
    try {
      const keys: MarketKey[] = ["hbarx", "hbar", "sauce"];
      const results = await Promise.all(
        keys.map(async (key) => {
          const state = await deps.marketData.loadMarketState(key);
          let ensRecords = null;
          try {
            ensRecords = await deps.ens.readMarketRecords(state.def.ensName);
          } catch {
            ensRecords = null;
          }
          return {
            ...state.snapshot,
            oracleSource: state.oracleSource,
            ensRecords,
          };
        })
      );
      res.json({ markets: results });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.post("/api/quote", async (req, res) => {
    try {
      const marketKey = parseMarketKey(req.body?.marketKey);
      const collateralAmount = Number(req.body?.collateralAmount ?? 0);
      const requestedUsdc = Number(req.body?.requestedUsdc ?? 0);

      if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) {
        res.status(400).json({ error: "collateralAmount must be > 0" });
        return;
      }
      if (!Number.isFinite(requestedUsdc) || requestedUsdc <= 0) {
        res.status(400).json({ error: "requestedUsdc must be > 0" });
        return;
      }

      const decision = await deps.underwriteLoop.quoteRequest(
        marketKey,
        collateralAmount,
        requestedUsdc
      );
      res.json({ decision });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get("/api/positions", async (req, res) => {
    try {
      const borrower = req.query.borrower ? String(req.query.borrower) : undefined;
      const loans = await deps.loanStore.fetchAllLoans(borrower);

      const stateCache = new Map<
        MarketKey,
        Awaited<ReturnType<MarketDataService["loadMarketState"]>>
      >();
      const positions = [];

      for (const loan of loans) {
        let st = stateCache.get(loan.marketKey);
        if (!st) {
          st = await deps.marketData.loadMarketState(loan.marketKey);
          stateCache.set(loan.marketKey, st);
        }
        const exitQuote = computeExitQuote(
          st.quoteV2AtSize,
          st.v3Bids,
          loan.collateralAmount,
          st.v2RouteDescription
        );
        const oracleValue = loan.collateralAmount * st.oraclePriceUsd;
        const haircutBps =
          oracleValue > 0 && exitQuote.bestExitUsdc < oracleValue
            ? Math.round(((oracleValue - exitQuote.bestExitUsdc) / oracleValue) * 10_000)
            : 0;
        positions.push(
          deps.loanStore.toEnrichedPosition(
            loan,
            oracleValue,
            exitQuote.bestExitUsdc,
            haircutBps,
            st.def.liquidationThresholdBps
          )
        );
      }

      res.json({ positions });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get("/api/logs", async (req, res) => {
    try {
      const topicId = req.query.topicId ? String(req.query.topicId) : undefined;
      const topicIds = topicId
        ? [topicId]
        : [
            deps.config.markets.hbarx.hcsTopicId,
            deps.config.markets.hbar.hcsTopicId,
            deps.config.markets.sauce.hcsTopicId,
          ].filter(Boolean);

      if (topicIds.length === 0) {
        res.status(503).json({
          error:
            "No HCS topics configured. Run `npm --workspace=agent run setup:hcs` and populate HCS_TOPIC_* in .env.",
        });
        return;
      }

      const mirrorResults = await Promise.all(
        topicIds.map((id) => deps.mirror.fetchTopicMessages(id, 25))
      );
      const logs = mirrorResults
        .flat()
        .filter((m) => m.record !== null)
        .sort((a, b) => b.consensusTimestamp.localeCompare(a.consensusTimestamp));

      res.json({
        logs: logs.map((m) => ({
          topicId: m.topicId,
          sequenceNumber: m.sequenceNumber,
          hcsRef: `${m.topicId}#${m.sequenceNumber}`,
          consensusTimestamp: m.consensusTimestamp,
          record: m.record,
        })),
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  app.get("/api/ens", async (_req, res) => {
    try {
      const marketNames = [
        deps.config.markets.hbarx.ensName,
        deps.config.markets.hbar.ensName,
        deps.config.markets.sauce.ensName,
      ];
      const agentIdentity = await deps.ens.readAgentIdentity(deps.config.agentEnsName);
      const marketRecords = [];
      for (const n of marketNames) {
        marketRecords.push(await deps.ens.readMarketRecords(n));
      }
      res.json({
        rootDomain: deps.config.ensRootDomain,
        network: deps.config.ensNetwork,
        universalResolver: deps.config.ensUniversalResolverAddress,
        permissionedResolver: deps.config.ensPermissionedResolverAddress || null,
        agentIdentity,
        markets: marketRecords,
      });
    } catch (err) {
      res.status(503).json({
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  return app;
}
