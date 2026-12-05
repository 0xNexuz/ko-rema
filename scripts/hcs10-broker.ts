/**
 * Lists an HCS-10 agent in the Hashgraph Online Registry Broker, which issues the
 * HCS-14 UAID and (free on SKALE Base) an ERC-8004 identity. Quote first; only
 * registers when the quote has no credit shortfall.
 */
import { RegistryBrokerClient } from "@hashgraphonline/standards-sdk";

export async function registerInBroker(params: {
  accountId: string;
  privateKey: string;
  network: "testnet" | "mainnet";
  profile: Record<string, any>;
  inboundTopicId: string;
  quoteOnly?: boolean;
}): Promise<Record<string, any>> {
  const client: any = new RegistryBrokerClient({});
  const out: Record<string, any> = { baseUrl: "https://hol.org/registry/api/v1" };
  await client.authenticateWithLedgerCredentials({
    accountId: params.accountId,
    network: `hedera:${params.network}`,
    hederaPrivateKey: params.privateKey,
    expiresInMinutes: 10,
    label: "ko-rema-hcs10",
  });
  out.ledgerAuth = "ok";

  const payload = {
    profile: params.profile,
    registry: "hashgraph-online",
    communicationProtocol: "hcs-10",
    endpoint: `${params.inboundTopicId}@${params.accountId}`,
    metadata: {
      provider: "ko-rema",
      category: "defi-lending",
      openConvAICompatible: true,
      nativeId: `hedera:${params.network}:${params.accountId}`,
      publicUrl: "https://korema.vercel.app",
    },
  };
  const quote = await client.getRegistrationQuote(payload);
  out.quote = quote;
  if (params.quoteOnly) return out;
  if ((quote?.shortfallCredits ?? 0) > 0) {
    out.skipped = `credit shortfall ${quote.shortfallCredits}`;
    return out;
  }
  const reg = await client.registerAgent(payload);
  out.registration = reg;
  let uaid = reg?.uaid;
  if (!uaid && reg?.attemptId) {
    const final = await client.waitForRegistrationCompletion(reg.attemptId, {
      intervalMs: 3000,
      timeoutMs: 4 * 60 * 1000,
    });
    out.final = final;
    uaid = final?.uaid;
  }
  out.uaid = uaid;
  return out;
}
