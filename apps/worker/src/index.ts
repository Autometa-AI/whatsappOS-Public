import * as Sentry from "@sentry/bun";
import { createDb } from "@whatsappos/db";
import { createLogger, getEnv } from "@whatsappos/shared";
import { startInboundWorker } from "./workers/inbound";
import { startListingStatusRunner } from "./workers/listing-status";
import { startPendingRecoveryRunner } from "./workers/pending-recovery";
import { startViewingTimeoutRunner } from "./workers/viewing-timeout";

const env = getEnv();

if (env.SENTRY_DSN) {
  Sentry.init({
    dsn: env.SENTRY_DSN,
    environment: env.NODE_ENV,
    tracesSampleRate: env.NODE_ENV === "production" ? 0.1 : 1.0,
  });
}

const log = createLogger({
  level: env.LOG_LEVEL,
  service: "worker",
  onError: (level, msg, meta) => {
    if (env.SENTRY_DSN) {
      Sentry.captureMessage(msg, {
        level: level === "error" ? "error" : "warning",
        extra: meta,
      });
    }
  },
});

if (import.meta.main) {
  const db = createDb({ connectionString: env.DATABASE_URL, max: 8 });

  const inboundWorker = startInboundWorker({
    db,
    log,
    redisUrl: env.REDIS_URL,
    concurrency: 4,
  });

  const stopRecovery = startPendingRecoveryRunner({
    db,
    log,
    intervalMs: 60_000,
  });
  const stopViewingTimeout = startViewingTimeoutRunner({
    db,
    log,
    intervalMs: 60_000,
  });
  const stopListingStatus = startListingStatusRunner({
    db,
    log,
    intervalMs: 60_000,
  });

  log.info("worker booted", { nodeEnv: env.NODE_ENV });

  const shutdown = async (signal: string) => {
    log.info("worker shutdown initiated", { signal });
    stopRecovery();
    stopViewingTimeout();
    stopListingStatus();
    await inboundWorker.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
}
