/**
 * Fallback HCS-11 profile publisher that writes the profile straight to Hedera as an
 * HCS-1 file (zstd + base64 chunks on a topic with a submit key and no admin key),
 * then points the account memo at it ("hcs-11:hcs://1/<topic>").
 *
 * Used when the Kiloscribe inscription service rejects auth, so the profile still lives
 * fully on chain. Needs Node >= 22.15 for zlib zstd (registration runs locally).
 */
import {
  AccountId,
  AccountUpdateTransaction,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hashgraph/sdk";
import { createHash } from "crypto";
import * as zlib from "zlib";

function parseKey(key: string): PrivateKey {
  if (key.startsWith("0x")) return PrivateKey.fromStringECDSA(key.slice(2));
  if (key.startsWith("3030")) return PrivateKey.fromStringDer(key);
  return PrivateKey.fromStringDer(key);
}

export function hederaClient(net: "testnet" | "mainnet", accountId: string, key: string): Client {
  const c = net === "mainnet" ? Client.forMainnet() : Client.forTestnet();
  c.setOperator(AccountId.fromString(accountId), parseKey(key));
  return c;
}

export async function inscribeHcs1Json(
  client: Client,
  submitKey: PrivateKey,
  json: unknown
): Promise<string> {
  const zstdCompressSync = (zlib as any).zstdCompressSync as ((b: Buffer, o?: any) => Buffer) | undefined;
  if (!zstdCompressSync) throw new Error("This Node.js has no zlib zstd support (needs >= 22.15)");

  const raw = Buffer.from(JSON.stringify(json), "utf8");
  const hash = createHash("sha256").update(raw).digest("hex");
  const compressed = zstdCompressSync(raw, {
    params: { [(zlib as any).constants.ZSTD_c_compressionLevel]: 10 },
  });
  const b64 = `data:application/json;base64,${compressed.toString("base64")}`;

  const tx = await new TopicCreateTransaction()
    .setTopicMemo(`${hash}:zstd:base64`)
    .setSubmitKey(submitKey.publicKey)
    .execute(client);
  const topicId = (await tx.getReceipt(client)).topicId!.toString();

  const CHUNK = 900; // keeps each {"o":n,"c":"..."} message under 1024 bytes
  for (let i = 0, o = 0; i < b64.length; i += CHUNK, o++) {
    const msg = JSON.stringify({ o, c: b64.slice(i, i + CHUNK) });
    const sub = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(msg)
      .freezeWith(client)
      .sign(submitKey);
    await (await sub.execute(client)).getReceipt(client);
  }
  return topicId;
}

export async function setHcs11Memo(client: Client, accountId: string, key: PrivateKey, profileTopicId: string): Promise<void> {
  const tx = await new AccountUpdateTransaction()
    .setAccountId(AccountId.fromString(accountId))
    .setAccountMemo(`hcs-11:hcs://1/${profileTopicId}`)
    .freezeWith(client)
    .sign(key);
  await (await tx.execute(client)).getReceipt(client);
}

export { parseKey };
