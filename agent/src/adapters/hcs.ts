import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from "@hashgraph/sdk";
import { HcsAuditRecord, HederaNetwork } from "@ko-rema/shared";

export interface PublishedHcsMessage {
  topicId: string;
  sequenceNumber: number;
  hcsRef: string;
  transactionId: string;
  record: HcsAuditRecord;
  consensusTimestamp: string;
}

/**
 * Live Hedera Consensus Service (HCS) publisher.
 * Requires real Hedera operator credentials and a provisioned topic ID;
 * never fabricates local fake HCS receipts.
 */
export class HcsPublisher {
  private readonly client: Client | null = null;

  constructor(network: HederaNetwork, accountId: string, privateKey: string) {
    if (accountId && privateKey) {
      const client = network === "mainnet" ? Client.forMainnet() : Client.forTestnet();
      const key = privateKey.startsWith("0x")
        ? PrivateKey.fromStringECDSA(privateKey.slice(2))
        : PrivateKey.fromStringDer(privateKey);
      client.setOperator(AccountId.fromString(accountId), key);
      this.client = client;
    }
  }

  isConfigured(): boolean {
    return this.client !== null;
  }

  close(): void {
    if (this.client) {
      this.client.close();
    }
  }

  private requireClient(): Client {
    if (!this.client) {
      throw new Error(
        "HCS publisher is not configured. Set HEDERA_ACCOUNT_ID and HEDERA_PRIVATE_KEY in .env."
      );
    }
    return this.client;
  }

  async createTopic(memo: string): Promise<string> {
    const client = this.requireClient();
    const tx = await new TopicCreateTransaction().setTopicMemo(memo).execute(client);
    const receipt = await tx.getReceipt(client);
    if (!receipt.topicId) {
      throw new Error("HCS TopicCreateTransaction returned empty topicId");
    }
    return receipt.topicId.toString();
  }

  /**
   * Anchors a structured JSON audit record to Hedera Consensus Service BEFORE
   * executing any LoanBook smart contract call.
   */
  async publish(topicId: string, record: HcsAuditRecord): Promise<PublishedHcsMessage> {
    const client = this.requireClient();
    if (!topicId || topicId === "0.0.0") {
      throw new Error(
        `Missing HCS topic ID for ${record.market}. Run "npm --workspace=agent run setup:hcs" and populate HCS_TOPIC_${record.market} in .env.`
      );
    }

    const tx = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(JSON.stringify(record))
      .execute(client);
    const receipt = await tx.getReceipt(client);
    const seq = Number(receipt.topicSequenceNumber?.toString() ?? "0");

    return {
      topicId,
      sequenceNumber: seq,
      hcsRef: `${topicId}#${seq}`,
      transactionId: tx.transactionId.toString(),
      record,
      consensusTimestamp: new Date().toISOString(),
    };
  }
}
