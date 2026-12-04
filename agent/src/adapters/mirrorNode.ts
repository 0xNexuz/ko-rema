import { HcsAuditRecord } from "@ko-rema/shared";

export interface MirrorHcsMessage {
  topicId: string;
  sequenceNumber: number;
  consensusTimestamp: string;
  record: HcsAuditRecord | null;
  rawMessage: string;
}

export class MirrorNodeAdapter {
  constructor(private readonly mirrorBaseUrl: string) {}

  async fetchTopicMessages(topicId: string, limit = 25): Promise<MirrorHcsMessage[]> {
    if (!topicId || topicId === "0.0.0") return [];
    try {
      const url = `${this.mirrorBaseUrl}/api/v1/topics/${encodeURIComponent(topicId)}/messages?limit=${limit}&order=desc`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return [];
      const data = (await res.json()) as {
        messages?: Array<{
          sequence_number: number;
          consensus_timestamp: string;
          message: string;
        }>;
      };
      if (!Array.isArray(data.messages)) return [];

      return data.messages.map((m) => {
        const decoded = Buffer.from(m.message, "base64").toString("utf8");
        let parsed: HcsAuditRecord | null = null;
        try {
          parsed = JSON.parse(decoded) as HcsAuditRecord;
        } catch {
          parsed = null;
        }
        return {
          topicId,
          sequenceNumber: m.sequence_number,
          consensusTimestamp: m.consensus_timestamp,
          record: parsed,
          rawMessage: decoded,
        };
      });
    } catch {
      return [];
    }
  }

  async fetchContractLogs(contractAddress: string, limit = 25): Promise<unknown[]> {
    if (!contractAddress) return [];
    try {
      const url = `${this.mirrorBaseUrl}/api/v1/contracts/${encodeURIComponent(contractAddress)}/results/logs?limit=${limit}&order=desc`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return [];
      const data = (await res.json()) as { logs?: unknown[] };
      return Array.isArray(data.logs) ? data.logs : [];
    } catch {
      return [];
    }
  }
}
