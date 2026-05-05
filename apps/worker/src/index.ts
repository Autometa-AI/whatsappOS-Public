import * as Sentry from "@sentry/bun";
import { createLogger, getEnv } from "@whatsappos/shared";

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
  log.info("worker booted (queues registered in stage 2)", { nodeEnv: env.NODE_ENV });
}
