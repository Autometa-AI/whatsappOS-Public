import { type Database, messages, sql } from "@whatsappos/db";
import { type Logger, getEnv } from "@whatsappos/shared";
import twilio, { type Twilio } from "twilio";

export type TwilioClient = Pick<Twilio, "messages">;

let cachedClient: TwilioClient | undefined;

export function getTwilioClient(): TwilioClient {
  if (!cachedClient) {
    const env = getEnv();
    cachedClient = twilio(env.TWILIO_ACCOUNT_SID, env.TWILIO_AUTH_TOKEN);
  }
  return cachedClient;
}

export function resetTwilioClient(): void {
  cachedClient = undefined;
}

export interface TwoPhaseSendArgs {
  conversationId: string;
  toPhone: string;
  body: string;
  /** From number; defaults to env.TWILIO_WHATSAPP_FROM. */
  fromPhone?: string;
  /** grounded_listing_ids audit trail (post-check layer 4). */
  groundedListingIds?: string[];
  /** agent_action_json audit trail (tool calls etc.). */
  agentActionJson?: unknown;
  /** Mark the outbound row as the result of a debounced batch. */
  wasBatched?: boolean;
  batchSize?: number;
  /** Inject a logger; otherwise silent. */
  log?: Logger;
  /** Override the Twilio client (DI for tests). */
  client?: TwilioClient;
  /** Cap the cost-tracking call's idempotency on retries; tests use this. */
  now?: () => Date;
}

export interface TwoPhaseSendResult {
  messageId: string;
  twilioSid: string;
}

/**
 * H4 two-phase send:
 *   Phase 1 — INSERT messages row with status='pending'. Tiny txn, no I/O.
 *   Phase 2 — Call Twilio outside the txn. If we crash here, the pending row
 *             is left for the recovery cron to retry. NEVER wrap step 2 in
 *             a DB transaction (per CLAUDE.md operational rule 5 / H4).
 *   Phase 3 — UPDATE row with sid + status='sent'.
 *
 * On Twilio error, status flips to 'failed' and the error is rethrown. The
 * recovery cron treats only status='pending' rows as retryable.
 */
export async function sendWhatsAppTwoPhase(
  db: Database,
  args: TwoPhaseSendArgs,
): Promise<TwoPhaseSendResult> {
  const env = getEnv();
  const client = args.client ?? getTwilioClient();
  const fromPhone = args.fromPhone ?? env.TWILIO_WHATSAPP_FROM;
  const toAddress = args.toPhone.startsWith("whatsapp:")
    ? args.toPhone
    : `whatsapp:${args.toPhone}`;

  // Phase 1: insert pending row. The id will also serve as our app-side
  // idempotency token surfaced via Twilio's StatusCallback later.
  const [inserted] = await db
    .insert(messages)
    .values({
      conversationId: args.conversationId,
      direction: "outbound",
      body: args.body,
      status: "pending",
      groundedListingIds: args.groundedListingIds ?? [],
      agentActionJson: args.agentActionJson as never,
      wasBatched: args.wasBatched ?? false,
      batchSize: args.batchSize,
    })
    .returning({ id: messages.id });

  if (!inserted) {
    throw new Error("failed to insert pending outbound row");
  }
  const messageId = inserted.id;

  // Phase 2: call Twilio OUTSIDE the txn. A crash here leaves a pending row
  // for the recovery cron to retry. A success returns the Twilio SID.
  let twilioSid: string;

  // CHAT_DEV_MODE: short-circuit the actual Twilio API call so the browser
  // chat UI can render the agent's reply without sending real WhatsApp
  // traffic. The DB row still gets a synthetic sid + status='sent', so all
  // downstream logic (post-checks, history, dashboard) sees it as a normal
  // outbound. Production never sets this env var.
  if (process.env.CHAT_DEV_MODE === "1") {
    twilioSid = `chat-dev-out-${messageId}`;
    await db
      .update(messages)
      .set({ status: "sent", twilioSid })
      .where(sql`${messages.id} = ${messageId}`);
    args.log?.info("twilio send skipped (CHAT_DEV_MODE)", { message_id: messageId });
    return { messageId, twilioSid };
  }

  try {
    const result = await client.messages.create({
      from: fromPhone,
      to: toAddress,
      body: args.body,
    });
    twilioSid = result.sid;
  } catch (err) {
    args.log?.error("twilio send failed", {
      message_id: messageId,
      err: err instanceof Error ? err.message : String(err),
    });
    await db.update(messages).set({ status: "failed" }).where(sql`${messages.id} = ${messageId}`);
    throw err;
  }

  // Phase 3: record the SID and mark sent.
  await db
    .update(messages)
    .set({ status: "sent", twilioSid })
    .where(sql`${messages.id} = ${messageId}`);

  args.log?.info("twilio send ok", { message_id: messageId, twilio_sid: twilioSid });
  return { messageId, twilioSid };
}

export interface RecoverPendingArgs {
  /** How old (in ms) a pending row must be to be eligible for retry. Default 60_000. */
  staleAfterMs?: number;
  /** Max rows to retry in one pass (avoid storms after long outages). Default 50. */
  batchSize?: number;
  log?: Logger;
  client?: TwilioClient;
}

export interface RecoverPendingResult {
  inspected: number;
  recovered: number;
  failed: number;
}

/**
 * H4 recovery cron: re-attempts any outbound message stuck in status='pending'
 * for more than `staleAfterMs`. Only the body, conversation_id, twilio_sid,
 * and to-phone (looked up via the conversation's lead) are needed. We accept
 * the rare risk of duplicate delivery if Twilio actually accepted the original
 * send before our connection died — this is documented in CLAUDE.md as the
 * pilot 1 tradeoff (the 60s grace window keeps it small).
 */
export async function recoverPendingOutbound(
  db: Database,
  args: RecoverPendingArgs = {},
): Promise<RecoverPendingResult> {
  const staleAfterMs = args.staleAfterMs ?? 60_000;
  const batchSize = args.batchSize ?? 50;
  const client = args.client ?? getTwilioClient();
  const env = getEnv();

  const stale = (await db.execute<{
    id: string;
    body: string;
    phone: string;
  }>(
    sql`
      SELECT m.id, m.body, l.phone
      FROM messages m
      JOIN conversations c ON c.id = m.conversation_id
      JOIN leads l ON l.id = c.lead_id
      WHERE m.direction = 'outbound'
        AND m.status = 'pending'
        AND m.sent_at < now() - (${staleAfterMs}::int * interval '1 millisecond')
      ORDER BY m.sent_at ASC
      LIMIT ${batchSize}
    `,
  )) as unknown as Array<{ id: string; body: string; phone: string }>;

  let recovered = 0;
  let failed = 0;
  for (const row of stale) {
    const toAddress = row.phone.startsWith("whatsapp:") ? row.phone : `whatsapp:${row.phone}`;
    try {
      const result = await client.messages.create({
        from: env.TWILIO_WHATSAPP_FROM,
        to: toAddress,
        body: row.body,
      });
      await db
        .update(messages)
        .set({ status: "sent", twilioSid: result.sid })
        .where(sql`${messages.id} = ${row.id}`);
      recovered += 1;
      args.log?.info("recovery sent", { message_id: row.id, twilio_sid: result.sid });
    } catch (err) {
      await db.update(messages).set({ status: "failed" }).where(sql`${messages.id} = ${row.id}`);
      failed += 1;
      args.log?.error("recovery failed", {
        message_id: row.id,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return { inspected: stale.length, recovered, failed };
}
