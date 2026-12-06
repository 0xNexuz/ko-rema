import express from "express";
import { MarketKey } from "@ko-rema/shared";
import { HTTPFacilitatorClient, x402ResourceServer } from "@x402/core/server";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentPayload, PaymentRequirements } from "@x402/core/types";
import { AgentConfig } from "../config/env.js";
import { UserFacingError } from "./demoActions.js";

/**
 * x402 pay per answer. Any agent (or script) can buy a Ko-Rema answer with one HBAR
 * micro payment, no account and no API key: the route answers 402 with the price, the
 * caller signs a Hedera TransferTransaction to the agent's account, and a hosted
 * facilitator verifies and submits it. The answer is computed before settlement, so a
 * caller is only charged when there is an answer to give.
 *
 * Fails closed: if the facilitator cannot be reached the paid routes return one plain
 * sentence (503) and the rest of the API keeps working.
 */

const HBAR = "0.0.0"; // native HBAR in the Hedera exact scheme
const TINYBARS_PER_HBAR = 100_000_000;

export interface X402Deps {
  config: AgentConfig;
  assess: (market: MarketKey, collateral?: number) => Promise<unknown>;
  quote: (market: MarketKey, collateral: number, usdc: number, borrower?: string) => Promise<unknown>;
}

interface PaidRoute {
  path: string;
  priceHbar: number;
  description: string;
  body: Record<string, string>;
  example: Record<string, unknown>;
}

export const X402_ROUTES = {
  assess: {
    path: "/x402/assess",
    priceHbar: Number(process.env.X402_ASSESS_PRICE_HBAR || 0.05),
    description:
      "What is this collateral really worth? Oracle price, the real SaucerSwap exit for the exact size, divergence, manipulation flag and the cost to fake the price.",
    body: { market: "hbarx | hbar | sauce", collateral: "number, optional (token units)" },
    example: { market: "hbarx", collateral: 2000 },
  },
  quote: {
    path: "/x402/quote",
    priceHbar: Number(process.env.X402_QUOTE_PRICE_HBAR || 0.1),
    description:
      "Would Ko-Rema lend this? APPROVE, DOWNSIZE_APPROVE or REJECT with the max USDC, health and the reason.",
    body: {
      market: "hbarx | hbar | sauce",
      collateral: "number (token units)",
      usdc: "number (USDC to borrow)",
      borrower: "EVM address, optional",
    },
    example: { market: "hbarx", collateral: 2000, usdc: 100 },
  },
} satisfies Record<string, PaidRoute>;

function parseMarket(raw: unknown): MarketKey | null {
  return raw === "hbarx" || raw === "hbar" || raw === "sauce" ? raw : null;
}

function positive(raw: unknown): number | null {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** "0.0.123@1700000000.123456789" -> "0.0.123-1700000000-123456789" (HashScan / mirror node form). */
export function hashscanTxId(txId: string): string {
  const at = txId.indexOf("@");
  if (at < 0) return txId;
  return `${txId.slice(0, at)}-${txId.slice(at + 1).replace(".", "-")}`;
}

export function mountX402(app: express.Express, deps: X402Deps) {
  const network = (process.env.X402_NETWORK || "hedera:testnet") as `${string}:${string}`;
  const hashscanNet = network === "hedera:mainnet" ? "mainnet" : "testnet";
  const facilitatorUrl = process.env.X402_FACILITATOR_URL || "https://x402.org/facilitator";
  const payTo = process.env.X402_PAY_TO || deps.config.hederaAccountId;
  const publicUrl = (process.env.X402_PUBLIC_URL || "https://ko-rema-agent.onrender.com").replace(/\/$/, "");

  // Lazy, retrying init: the Hedera scheme (which pulls in the Hiero SDK, ~60 MB) is only
  // loaded and the facilitator only contacted when a paid route is first hit, so neither a
  // facilitator outage nor the extra memory touches boot.
  let ready: Promise<x402ResourceServer> | null = null;
  const ensureReady = () => {
    if (!ready) {
      ready = Promise.race([
        (async () => {
          const { ExactHederaScheme } = await import("@x402/hedera/exact/server");
          const server = new x402ResourceServer(
            new HTTPFacilitatorClient({ url: facilitatorUrl })
          ).register("hedera:*", new ExactHederaScheme());
          await server.initialize();
          return server;
        })(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("facilitator init timed out")), 15_000)
        ),
      ]).catch((err) => {
        ready = null;
        throw err;
      });
    }
    return ready;
  };

  const PAUSED = "Paid answers are paused for a moment. Please try again shortly, or use the free endpoint.";

  const hashscanTx = (id: string) => `https://hashscan.io/${hashscanNet}/transaction/${hashscanTxId(id)}`;

  app.get("/x402", (_req, res) => {
    res.json({
      service: "Ko-Rema lending agent",
      protocol: "x402 v2, scheme exact",
      network,
      asset: "HBAR",
      payTo,
      facilitator: facilitatorUrl,
      endpoints: Object.values(X402_ROUTES).map((r) => ({
        method: "POST",
        url: `${publicUrl}${r.path}`,
        priceHbar: r.priceHbar,
        priceTinybars: Math.round(r.priceHbar * TINYBARS_PER_HBAR),
        description: r.description,
        body: r.body,
        example: r.example,
      })),
      howToPay: [
        "POST to an endpoint with no payment. You get 402 and a PAYMENT-REQUIRED header (also in the JSON body).",
        "Sign the Hedera transfer it asks for with @x402/hedera (ExactHederaScheme) and resend with the PAYMENT-SIGNATURE header. @x402/fetch does both steps for you.",
        "The answer comes back with the settlement transaction and its HashScan link. You are only charged when there is an answer.",
      ],
      free: {
        quote: `${publicUrl}/api/quote`,
        markets: `${publicUrl}/api/markets`,
      },
    });
  });

  const paid = (
    route: PaidRoute,
    parse: (body: any) => () => Promise<unknown>
  ): express.RequestHandler => {
    return async (req, res) => {
      res.setHeader("Access-Control-Expose-Headers", "PAYMENT-REQUIRED, PAYMENT-RESPONSE");

      // 1. Validate the question first, so nobody pays for a malformed request.
      let run: () => Promise<unknown>;
      try {
        run = parse(req.body ?? {});
      } catch (err) {
        res.status(400).json({ error: err instanceof UserFacingError ? err.message : "Check the request body and try again." });
        return;
      }

      // 2. Price it.
      let requirements: PaymentRequirements[];
      let resourceServer: x402ResourceServer;
      try {
        resourceServer = await ensureReady();
        requirements = await resourceServer.buildPaymentRequirements({
          scheme: "exact",
          network,
          payTo,
          price: { asset: HBAR, amount: String(Math.round(route.priceHbar * TINYBARS_PER_HBAR)) },
          maxTimeoutSeconds: 120,
        });
      } catch (err) {
        console.error("[ko-rema/x402] facilitator unavailable:", err);
        res.status(503).json({ error: PAUSED });
        return;
      }

      const resource = { url: `${publicUrl}${route.path}`, description: route.description, mimeType: "application/json" };
      const askForPayment = async (message: string) => {
        const pr = await resourceServer.createPaymentRequiredResponse(requirements, resource, message);
        res.setHeader("PAYMENT-REQUIRED", encodePaymentRequiredHeader(pr));
        res.status(402).json({ ...pr, message });
      };

      const header = req.header("payment-signature") || req.header("x-payment");
      if (!header) {
        await askForPayment(`This answer costs ${route.priceHbar} HBAR. Pay with x402 to get it.`);
        return;
      }

      try {
        // 3. Verify the signed transfer without submitting it.
        let payload: PaymentPayload;
        try {
          payload = decodePaymentSignatureHeader(header);
        } catch {
          await askForPayment("The payment could not be read. Please sign a new one.");
          return;
        }
        const match = resourceServer.findMatchingRequirements(requirements, payload);
        if (!match) {
          await askForPayment("The payment does not match this price. Please sign a new one.");
          return;
        }
        const verified = await resourceServer.verifyPayment(payload, match);
        if (!verified.isValid) {
          console.warn("[ko-rema/x402] verify rejected:", verified.invalidReason, verified.invalidMessage);
          await askForPayment("The payment was not accepted. Check the balance and sign a new one.");
          return;
        }

        // 4. Compute the answer. If this fails the payment is never submitted.
        let result: unknown;
        try {
          result = await run();
        } catch (err) {
          if (err instanceof UserFacingError) {
            res.status(400).json({ error: err.message });
            return;
          }
          console.error("[ko-rema/x402] answer failed, payment not settled:", err);
          res.status(503).json({ error: "The agent couldn't answer right now. You were not charged. Please try again shortly." });
          return;
        }

        // 5. Settle on Hedera, then hand back the answer and the receipt.
        const settled = await resourceServer.settlePayment(payload, match);
        if (!settled.success) {
          console.warn("[ko-rema/x402] settle failed:", settled.errorReason, settled.errorMessage);
          await askForPayment("The payment could not be settled. You were not charged. Please sign a new one.");
          return;
        }
        res.setHeader("PAYMENT-RESPONSE", encodePaymentResponseHeader(settled));
        res.json({
          result,
          payment: {
            amountHbar: route.priceHbar,
            payer: settled.payer ?? verified.payer ?? null,
            payTo,
            network: settled.network,
            transaction: settled.transaction,
            hashscan: hashscanTx(settled.transaction),
          },
        });
      } catch (err) {
        console.error("[ko-rema/x402] payment flow failed:", err);
        if (!res.headersSent) res.status(503).json({ error: PAUSED });
      }
    };
  };

  app.post(
    X402_ROUTES.assess.path,
    paid(X402_ROUTES.assess, (body) => {
      const market = parseMarket(body.market ?? body.marketKey);
      if (!market) throw new UserFacingError("Pick a market: hbarx, hbar or sauce.");
      const rawCollateral = body.collateral ?? body.collateralAmount;
      const collateral = rawCollateral === undefined ? undefined : positive(rawCollateral);
      if (collateral === null) throw new UserFacingError("Collateral must be a positive number.");
      return () => deps.assess(market, collateral);
    })
  );

  app.post(
    X402_ROUTES.quote.path,
    paid(X402_ROUTES.quote, (body) => {
      const market = parseMarket(body.market ?? body.marketKey);
      if (!market) throw new UserFacingError("Pick a market: hbarx, hbar or sauce.");
      const collateral = positive(body.collateral ?? body.collateralAmount);
      if (collateral === null) throw new UserFacingError("Enter how much collateral you want to deposit.");
      const usdc = positive(body.usdc ?? body.requestedUsdc);
      if (usdc === null) throw new UserFacingError("Enter how much USDC you want to borrow.");
      const borrower = typeof body.borrower === "string" ? body.borrower : undefined;
      return () => deps.quote(market, collateral, usdc, borrower);
    })
  );
}
