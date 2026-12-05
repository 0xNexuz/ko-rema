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
import { DemoActions, UserFacingError } from "./demoActions.js";

/** Logs the real error and sends the user one plain sentence (never a stack trace or raw code). */
function sendError(res: express.Response, err: unknown, plain: string, status = 503) {
  if (err instanceof UserFacingError) {
    res.status(400).json({ error: err.message });
    return;
  }
  console.error("[ko-rema/api]", plain, err);
  res.status(status).json({ error: plain });
}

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
  const demo = new DemoActions(deps.config, deps.loanStore, deps.hcs);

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
      sendError(res, err, "Live market data is taking longer than usual. Please try again in a few seconds.");
    }
  });

  app.post("/api/quote", async (req, res) => {
    try {
      const marketKey = parseMarketKey(req.body?.marketKey);
      const collateralAmount = Number(req.body?.collateralAmount ?? 0);
      const requestedUsdc = Number(req.body?.requestedUsdc ?? 0);

      if (!Number.isFinite(collateralAmount) || collateralAmount <= 0) {
        res.status(400).json({ error: "Enter how much collateral you want to deposit." });
        return;
      }
      if (!Number.isFinite(requestedUsdc) || requestedUsdc <= 0) {
        res.status(400).json({ error: "Enter how much USDC you want to borrow." });
        return;
      }

      const decision = await deps.underwriteLoop.quoteRequest(
        marketKey,
        collateralAmount,
        requestedUsdc
      );
      res.json({ decision });
    } catch (err) {
      sendError(res, err, "The agent couldn't price this loan right now. Please try again in a few seconds.");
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
      sendError(res, err, "Positions couldn't be loaded right now. Please try again shortly.");
    }
  });

  app.get("/api/logs", async (req, res) => {
    try {
      const topicId = req.query.topicId ? String(req.query.topicId) : undefined;
      const topicIds = topicId
        ? [topicId]
        : [
            deps.config.agentHcsTopicId,
            deps.config.markets.hbarx.hcsTopicId,
            deps.config.markets.hbar.hcsTopicId,
            deps.config.markets.sauce.hcsTopicId,
          ].filter(Boolean);

      if (topicIds.length === 0) {
        res.status(503).json({
          error:
            "The audit log is not set up on this deployment yet.",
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
      sendError(res, err, "The audit log couldn't be loaded right now. Please try again shortly.");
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
      sendError(res, err, "ENS records couldn't be read right now. Please try again shortly.");
    }
  });

  app.post("/api/faucet", async (req, res) => {
    try {
      const result = await demo.faucet(String(req.body?.address ?? ""), parseMarketKey(req.body?.marketKey));
      res.json(result);
    } catch (err) {
      sendError(res, err, "Test tokens couldn't be sent right now. Please try again in a minute.");
    }
  });

  app.post("/api/replay-attack", async (_req, res) => {
    try {
      res.json(await demo.replayAttack());
    } catch (err) {
      sendError(res, err, "The attack replay couldn't start right now. Please try again in a minute.");
    }
  });

  return app;
}
