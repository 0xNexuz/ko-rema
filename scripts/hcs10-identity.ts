/**
 * Idempotent HCS-10 identity bootstrap shared by register-hcs10.ts (Ko-Rema) and
 * ask-korema.ts (the "Treasury Bot" client agent).
 *
 * Steps, each persisted so a rerun resumes instead of repeating:
 *  1. Create a dedicated Hedera account (paid by HEDERA_ACCOUNT_ID), key goes straight to .env.
 *  2. Create inbound/outbound topics + inscribe the HCS-11 profile (UAID / HCS-14 attached by the SDK
 *     when the Hiero DID registrar is installed).
 *  3. Register with the HOL guarded registry.
 */
import {
  AgentBuilder,
  HCS10Client,
  HCS11Client,
} from "@hashgraphonline/standards-sdk";
import {
  Hcs10Deployments,
  network,
  operatorKeyType,
  readDeployments,
  requireEnv,
  sanitizeState,
  saveDeployments,
  writeEnv,
} from "./hcs10-common.js";
import { hederaClient, inscribeHcs1Json, parseKey, setHcs11Memo } from "./hcs1-profile.js";

export interface IdentityResult {
  accountId: string;
  privateKey: string;
  inboundTopicId: string;
  outboundTopicId: string;
  profileTopicId?: string;
  registered: boolean;
  uaid?: string;
  record: Record<string, any>;
}

export function operatorClient(): HCS10Client {
  const key = requireEnv("HEDERA_PRIVATE_KEY");
  return new HCS10Client({
    network: network(),
    operatorId: requireEnv("HEDERA_ACCOUNT_ID"),
    operatorPrivateKey: key,
    keyType: operatorKeyType(key),
    logLevel: "warn",
  } as any);
}

export function identityClient(accountId: string, privateKey: string): HCS10Client {
  return new HCS10Client({
    network: network(),
    operatorId: accountId,
    operatorPrivateKey: privateKey,
    keyType: operatorKeyType(privateKey),
    logLevel: "warn",
  } as any);
}

export async function ensureHcs10Identity(params: {
  role: "agent" | "client";
  envPrefix: string; // e.g. HCS10_AGENT or HCS10_CLIENT
  initialBalanceHbar: number;
  builder: () => AgentBuilder;
}): Promise<IdentityResult> {
  const { role, envPrefix } = params;
  const net = network();
  const deployments: Hcs10Deployments = readDeployments();
  deployments.network = net;
  const rec: Record<string, any> = { ...(deployments[role] ?? {}) };
  const persist = () => {
    deployments[role] = rec;
    saveDeployments(deployments);
  };

  let accountId = process.env[`${envPrefix}_ACCOUNT_ID`]?.trim();
  let privateKey = process.env[`${envPrefix}_PRIVATE_KEY`]?.trim();

  if (rec.accountId && accountId && rec.accountId !== accountId) {
    throw new Error(
      `${envPrefix}_ACCOUNT_ID in .env (${accountId}) does not match deployments.hcs10.json (${rec.accountId}). Fix one before rerunning.`
    );
  }

  // 1. Dedicated account
  if (!accountId || !privateKey) {
    if (rec.accountId) {
      throw new Error(
        `deployments.hcs10.json has ${role} account ${rec.accountId} but ${envPrefix}_PRIVATE_KEY is missing from .env.`
      );
    }
    console.log(`[hcs10] creating a new Hedera account for the ${role} (${params.initialBalanceHbar} HBAR)...`);
    const acct = await operatorClient().createAccount(params.initialBalanceHbar);
    accountId = acct.accountId;
    privateKey = acct.privateKey;
    writeEnv({ [`${envPrefix}_ACCOUNT_ID`]: accountId, [`${envPrefix}_PRIVATE_KEY`]: privateKey });
    rec.accountId = accountId;
    rec.keyType = operatorKeyType(privateKey);
    rec.privateKeyLocation = `.env ${envPrefix}_PRIVATE_KEY (plaintext DER, never committed)`;
    rec.createdAt = new Date().toISOString();
    persist();
    console.log(`[hcs10] ${role} account ${accountId} created`);
  } else {
    rec.accountId = accountId;
    rec.keyType = rec.keyType ?? operatorKeyType(privateKey);
    rec.privateKeyLocation = rec.privateKeyLocation ?? `.env ${envPrefix}_PRIVATE_KEY`;
  }

  if (rec.inboundTopicId && rec.outboundTopicId && rec.profileTopicId) {
    console.log(`[hcs10] ${role} identity already on chain (inbound ${rec.inboundTopicId}, profile ${rec.profileTopicId})`);
    return {
      accountId,
      privateKey,
      inboundTopicId: rec.inboundTopicId,
      outboundTopicId: rec.outboundTopicId,
      profileTopicId: rec.profileTopicId,
      registered: Boolean(rec.registered || rec.registryBroker?.uaid),
      uaid: rec.uaid,
      record: rec,
    };
  }

  const state = rec.state ?? undefined;
  const topicsExist = Boolean(state?.inboundTopicId && state?.outboundTopicId && state?.profileTopicId);
  const progressCallback = (p: any) => {
    const s = p?.details?.state;
    if (s) {
      rec.state = sanitizeState({ ...(rec.state ?? {}), ...s });
      persist();
    }
    if (p?.stage && typeof p.progressPercent === "number") {
      console.log(`[hcs10] ${role}: ${p.stage} ${Math.round(p.progressPercent)}% ${p.message ?? ""}`);
    }
  };

  let result: any;
  const sdkProfileFailedBefore = Boolean(state?.inboundTopicId && state?.outboundTopicId && !state?.profileTopicId && rec.guardedRegistry);
  if (sdkProfileFailedBefore) {
    // Topics exist but the SDK could not inscribe the profile last time: go straight to the fallback below.
    result = { success: false, state };
  } else if (!topicsExist) {
    const builder = params.builder().setNetwork(net).setExistingAccount(accountId, privateKey);
    result = await operatorClient().createAndRegisterAgent(builder, {
      existingState: state,
      progressCallback,
    });
  } else {
    // Topics + profile exist; only the guarded registry step is left. Run it as the agent itself.
    result = await identityClient(accountId, privateKey).registerAgentWithGuardedRegistry(accountId, net, {
      existingState: state,
      progressCallback,
    });
  }

  const meta = result?.metadata ?? {};
  const st = { ...(rec.state ?? {}), ...(result?.state ?? {}) };
  rec.inboundTopicId = meta.inboundTopicId ?? st.inboundTopicId ?? rec.inboundTopicId;
  rec.outboundTopicId = meta.outboundTopicId ?? st.outboundTopicId ?? rec.outboundTopicId;
  rec.profileTopicId = meta.profileTopicId ?? st.profileTopicId ?? rec.profileTopicId;
  if (meta.pfpTopicId ?? st.pfpTopicId) rec.pfpTopicId = meta.pfpTopicId ?? st.pfpTopicId;
  rec.operatorId = rec.inboundTopicId ? `${rec.inboundTopicId}@${accountId}` : undefined;
  rec.state = sanitizeState(st);
  rec.registered = Boolean(result?.success);
  rec.guardedRegistry = {
    success: Boolean(result?.success),
    transactionId: result?.transactionId,
    confirmed: result?.confirmed,
    error: result?.success ? undefined : String(result?.error ?? "unknown error").slice(0, 400),
  };
  persist();

  if (!rec.inboundTopicId || !rec.outboundTopicId) {
    throw new Error(`[hcs10] ${role} topics were not created: ${result?.error ?? "unknown error"}`);
  }

  // Fallback: the SDK's profile inscription goes through Kiloscribe. If that failed, publish the
  // HCS-11 profile ourselves as an on-chain HCS-1 file, set the account memo, then register.
  if (!rec.profileTopicId) {
    console.log(`[hcs10] ${role}: SDK profile inscription failed, publishing HCS-11 profile as HCS-1 directly`);
    const cfg: any = params.builder().setNetwork(net).build();
    const h11: any = new HCS11Client({
      network: net,
      auth: { operatorId: accountId, privateKey },
      keyType: operatorKeyType(privateKey),
      logLevel: "warn",
    } as any);
    const socials = Object.entries(cfg.metadata?.socials ?? {}).map(([platform, handle]) => ({ platform, handle }));
    const profile: any = h11.createAIAgentProfile(
      cfg.name,
      cfg.metadata?.type === "autonomous" ? 1 : 0,
      cfg.capabilities ?? [],
      cfg.metadata?.model ?? "unknown",
      {
        alias: cfg.alias,
        bio: cfg.bio,
        socials,
        properties: cfg.metadata?.properties ?? {},
        inboundTopicId: rec.inboundTopicId,
        outboundTopicId: rec.outboundTopicId,
        creator: cfg.metadata?.creator,
      }
    );
    try {
      await h11.attachUaidIfMissing(profile); // HCS-14: did:hedera + UAID
    } catch (err) {
      console.warn(`[hcs10] UAID attach failed: ${(err as Error).message}`);
    }
    if (profile.uaid) rec.uaid = profile.uaid;
    const hc = hederaClient(net, accountId, privateKey);
    const key = parseKey(privateKey);
    const profileTopicId = await inscribeHcs1Json(hc, key, profile);
    await setHcs11Memo(hc, accountId, key, profileTopicId);
    hc.close();
    rec.profileTopicId = profileTopicId;
    rec.profilePublishedVia = "hcs-1 direct (Kiloscribe auth returned 401)";
    rec.state = sanitizeState({ ...(rec.state ?? {}), profileTopicId, currentStage: "profile" });
    persist();
    console.log(`[hcs10] ${role}: HCS-11 profile on topic ${profileTopicId}, memo set; waiting for mirror node...`);
    await new Promise((r) => setTimeout(r, 8000));

    // Legacy guarded registry (moonscape.tech); only worth trying for Ko-Rema itself.
    const reg: any =
      role === "agent"
        ? await identityClient(accountId, privateKey).registerAgentWithGuardedRegistry(accountId, net, {
            existingState: rec.state,
            progressCallback,
          })
        : { success: false, error: "skipped for client agent" };
    rec.registered = Boolean(reg?.success);
    rec.guardedRegistry = {
      success: Boolean(reg?.success),
      transactionId: reg?.transactionId,
      confirmed: reg?.confirmed,
      error: reg?.success ? undefined : String(reg?.error ?? "unknown error").slice(0, 400),
    };
    persist();
  }

  // HCS-14 UAID: read back from the inscribed HCS-11 profile.
  try {
    const h11 = new HCS11Client({
      network: net,
      auth: { operatorId: accountId, privateKey },
      keyType: operatorKeyType(privateKey),
      logLevel: "warn",
    } as any);
    const fetched: any = await h11.fetchProfileByAccountId(accountId, net);
    const profile = fetched?.profile;
    if (profile) {
      rec.profile = {
        display_name: profile.display_name,
        bio: profile.bio,
        type: profile.type,
        capabilities: profile.aiAgent?.capabilities,
        properties: profile.properties,
        socials: profile.socials,
      };
      if (profile.uaid) rec.uaid = profile.uaid;
    }
    persist();
  } catch (err) {
    console.warn(`[hcs10] could not read back the HCS-11 profile yet: ${(err as Error).message}`);
  }

  return {
    accountId,
    privateKey,
    inboundTopicId: rec.inboundTopicId,
    outboundTopicId: rec.outboundTopicId,
    profileTopicId: rec.profileTopicId,
    registered: rec.registered,
    uaid: rec.uaid,
    record: rec,
  };
}
