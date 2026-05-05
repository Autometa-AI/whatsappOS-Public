import type { Database } from "@whatsappos/db";
import { type Logger, QUEUE, redisConnectionFromUrl } from "@whatsappos/shared";
import { Worker } from "bullmq";
import { runAgent } from "../agent/run";

export interface InboundJobData {
  conversationId: string;
  messageId: string;
  twilioSid: string;
  brokerageId: string;
  flushBatch?: boolean;
}

export interface InboundWorkerOptions {
  db: Database;
  log: Logger;
  redisUrl: string;
  concurrency?: number;
}

export function startInboundWorker(opts: InboundWorkerOptions): Worker<InboundJobData> {
  const connection = redisConnectionFromUrl(opts.redisUrl);
  const worker = new Worker<InboundJobData>(
    QUEUE.inbound,
    async (job) => {
      const start = performance.now();
      opts.log.info("inbound job picked up", {
        conversation_id: job.data.conversationId,
        message_id: job.data.messageId,
      });
      const result = await runAgent({
        db: opts.db,
        log: opts.log,
        conversationId: job.data.conversationId,
        messageId: job.data.messageId,
      });
      opts.log.info("inbound job done", {
        conversation_id: job.data.conversationId,
        message_id: job.data.messageId,
        result_kind: result.kind,
        elapsed_ms: Math.round(performance.now() - start),
      });
      return result;
    },
    {
      connection,
      concurrency: opts.concurrency ?? 4,
    },
  );

  worker.on("failed", (job, err) => {
    opts.log.error("inbound job failed", {
      job_id: job?.id,
      err: err instanceof Error ? err.message : String(err),
    });
  });

  return worker;
}
