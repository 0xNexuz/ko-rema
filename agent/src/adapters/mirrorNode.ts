import { HcsAuditRecord } from "@ko-rema/shared";

export interface MirrorHcsMessage {
  topicId: string;
  sequenceNumber: number;
  consensusTimestamp: string;
  record: HcsAuditRecord | null;
  rawMessage: string;
}

interface RawMirrorMessage {
  sequence_number: number;
  consensus_timestamp: string;
  message: string;
  chunk_info?: {
    initial_transaction_id?: {
      account_id?: string;
      transaction_valid_start?: string;
    };
    number?: number;
    total?: number;
  } | null;
}

export class MirrorNodeAdapter {
  constructor(private readonly mirrorBaseUrl: string) {}

  /**
   * Fetches HCS topic messages from Hedera Mirror Node and automatically reassembles
   * multi-chunk HCS messages (>1024 bytes) via chunk_info.initial_transaction_id.
   */
  async fetchTopicMessages(topicId: string, limit = 50): Promise<MirrorHcsMessage[]> {
    if (!topicId || topicId === "0.0.0") return [];
    try {
      const url = `${this.mirrorBaseUrl}/api/v1/topics/${encodeURIComponent(topicId)}/messages?limit=${limit}&order=desc`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return [];
      const data = (await res.json()) as { messages?: RawMirrorMessage[] };
      if (!Array.isArray(data.messages)) return [];

      const chunkGroups = new Map<
        string,
        {
          total: number;
          parts: Map<number, Buffer>;
          firstSeq: number;
          consensusTimestamp: string;
        }
      >();
      const assembled: MirrorHcsMessage[] = [];

      for (const m of data.messages) {
        const buf = Buffer.from(m.message, "base64");
        const total = m.chunk_info?.total ?? 1;
        const num = m.chunk_info?.number ?? 1;

        if (total > 1 && m.chunk_info?.initial_transaction_id) {
          const txKey = `${m.chunk_info.initial_transaction_id.account_id || ""}@${
            m.chunk_info.initial_transaction_id.transaction_valid_start || m.sequence_number
          }`;
          let grp = chunkGroups.get(txKey);
          if (!grp) {
            grp = {
              total,
              parts: new Map(),
              firstSeq: m.sequence_number,
              consensusTimestamp: m.consensus_timestamp,
            };
            chunkGroups.set(txKey, grp);
          }
          grp.parts.set(num, buf);
          grp.consensusTimestamp = m.consensus_timestamp;

          if (grp.parts.size === grp.total) {
            const ordered: Buffer[] = [];
            for (let i = 1; i <= grp.total; i++) {
              const part = grp.parts.get(i);
              if (part) ordered.push(part);
            }
            const decoded = Buffer.concat(ordered).toString("utf8");
            assembled.push(this.parseRecord(topicId, grp.firstSeq, grp.consensusTimestamp, decoded));
            chunkGroups.delete(txKey);
          }
        } else {
          const decoded = buf.toString("utf8");
          assembled.push(this.parseRecord(topicId, m.sequence_number, m.consensus_timestamp, decoded));
        }
      }

      return assembled.sort((a, b) => b.sequenceNumber - a.sequenceNumber);
    } catch {
      return [];
    }
  }

  private parseRecord(
    topicId: string,
    sequenceNumber: number,
    consensusTimestamp: string,
    decoded: string
  ): MirrorHcsMessage {
    let parsed: HcsAuditRecord | null = null;
    try {
      parsed = JSON.parse(decoded) as HcsAuditRecord;
    } catch {
      parsed = null;
    }
    return {
      topicId,
      sequenceNumber,
      consensusTimestamp,
      record: parsed,
      rawMessage: decoded,
    };
  }

  async fetchContractLogs(contractAddress: string, limit = 25): Promise<unknown[]> {
    if (!contractAddress) return [];
    try {
      const url = `${this.mirrorBaseUrl}/api/v1/contracts/${encodeURIComponent(contractAddress)}/results/logs?limit=${limit}&order=desc`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      if (!res.ok) return [];
      const data = (await res.json()) as { logs?: unknown[] };
      return Array.isArray(data.logs) ? data.logs : [];
    } catch {
      return [];
    }
  }
}
