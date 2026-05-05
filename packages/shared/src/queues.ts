export const QUEUE = {
  inbound: "whatsappos-inbound",
  outboundRecovery: "whatsappos-outbound-recovery",
  viewingTimeout: "whatsappos-viewing-timeout",
  followup: "whatsappos-followup",
  listingStatus: "whatsappos-listing-status",
  dailyReport: "whatsappos-daily-report",
  costAlert: "whatsappos-cost-alert",
  aiHealth: "whatsappos-ai-health",
} as const;

export type QueueName = (typeof QUEUE)[keyof typeof QUEUE];

export interface InboundJob {
  conversationId: string;
  messageId: string;
  twilioSid: string;
  brokerageId: string;
  /** Set when this job was scheduled by the debounce window flush, not the initial inbound. */
  flushBatch?: boolean;
}

export interface ViewingTimeoutJob {
  viewingId: string;
}

export interface FollowupJob {
  followUpQueueId: string;
}

export interface ListingStatusJob {
  /** Empty payload — worker scans for any change since last run. */
  scanFromTs?: string;
}

export function redisConnectionFromUrl(url: string): {
  host: string;
  port: number;
  username: string;
  password: string;
  tls: { rejectUnauthorized: boolean };
} {
  const parsed = new URL(url);
  return {
    host: parsed.hostname,
    port: Number(parsed.port || 6379),
    username: parsed.username || "default",
    password: parsed.password,
    tls: { rejectUnauthorized: true },
  };
}
