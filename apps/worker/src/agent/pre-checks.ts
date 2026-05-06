import { type Database, brokerages, conversations, leads, sql } from "@whatsappos/db";
import type { AgentContext, Logger, PreCheckResult } from "@whatsappos/shared";
import { writeAudit } from "../lib/audit";
import { postToChannel } from "../lib/slack";
import {
  classifyDeletionRequest,
  classifyInjection,
  classifyNegotiation,
  classifySpam,
} from "./classifiers";

/**
 * The 9-step pre-check chain per product-design.md §2:
 *   1. STOP keyword (regex)
 *   2. opted_out flag
 *   3. ai_paused flag
 *   4. spam classifier (Haiku)
 *   5. consent gate routing  -- handled in consent.ts (the run loop calls
 *      this BEFORE pre-checks for new conversations; pre-checks short
 *      circuits if current_step is awaiting_consent so that consent.ts
 *      can take over).
 *   6. HUMAN keyword (regex)
 *   7. current_handler != 'ai'
 *   8. negotiation/out-of-scope (Haiku)
 *   9. prompt injection (Haiku)
 *
 * First match wins; subsequent steps are skipped. The result tells the
 * orchestrator whether to short-circuit and which template to send (if any).
 */

// English/Arabic/Hindi opt-out keywords. Match as whole words (case-insensitive).
const STOP_REGEX = /\b(stop|unsubscribe|opt[\s-]?out|cancel|توقف|إلغاء|بند|बंद|रोको)\b/i;

// HUMAN keywords across the same languages.
const HUMAN_REGEX = /\b(human|agent|real\s*person|person|إنسان|بشري|वकील|असली\s*बंदा|इंसान)\b/i;

export interface PreChecksArgs {
  ctx: AgentContext;
  inboundBody: string;
  db: Database;
  log: Logger;
}

export async function runPreChecks(args: PreChecksArgs): Promise<PreCheckResult> {
  const { ctx, inboundBody, db, log } = args;

  // Step 1: STOP keyword
  if (STOP_REGEX.test(inboundBody)) {
    await markOptedOut(db, ctx.leadId, "stop_keyword");
    log.info("pre-check stop keyword", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "stop", replyTemplateKey: "opt_out_ack" };
  }

  // Step 2: lead opted out (handled separately for analytics; STOP also flips
  // this, but a lead might also be flipped manually).
  const leadRow = await db
    .select({ optedOut: leads.optedOut })
    .from(leads)
    .where(sql`${leads.id} = ${ctx.leadId}`)
    .limit(1);
  if (leadRow[0]?.optedOut) {
    log.info("pre-check opted out", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "opted_out" };
  }

  // Step 3: brokerage AI paused
  const brokerageRow = await db
    .select({ aiPaused: brokerages.aiPaused })
    .from(brokerages)
    .where(sql`${brokerages.id} = ${ctx.brokerageId}`)
    .limit(1);
  if (brokerageRow[0]?.aiPaused) {
    log.info("pre-check ai paused", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "ai_paused" };
  }

  // Step 4: spam classifier
  const spam = await classifySpam(inboundBody, { log });
  if (spam.spam) {
    await db
      .update(conversations)
      .set({ state: "spam" })
      .where(sql`${conversations.id} = ${ctx.conversationId}`);
    log.info("pre-check spam", {
      conversation_id: ctx.conversationId,
      kind: spam.kind,
    });
    return { shortCircuit: true, reason: "spam" };
  }

  // Step 5: consent gate is handled in consent.ts BEFORE pre-checks for
  // conversations whose current_step is awaiting_consent. If we got here
  // and current_step is still awaiting_consent, the orchestrator will route
  // to consent.ts directly. This step is essentially a no-op marker.
  if (ctx.currentStep === "awaiting_consent") {
    return { shortCircuit: true, reason: "consent_pending" };
  }

  // Step 6: HUMAN keyword
  if (HUMAN_REGEX.test(inboundBody)) {
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    log.info("pre-check human keyword", { conversation_id: ctx.conversationId });
    return { shortCircuit: true, reason: "human_keyword", replyTemplateKey: "human_handoff_ack" };
  }

  // Step 7: handler != 'ai'
  if (ctx.currentHandler !== "ai" && ctx.currentHandler !== "none") {
    log.info("pre-check handler not ai", {
      conversation_id: ctx.conversationId,
      handler: ctx.currentHandler,
    });
    return { shortCircuit: true, reason: "handler_not_ai" };
  }

  // Step 8: negotiation / out-of-scope.
  //
  // We DELIBERATELY only run this classifier once the lead has been
  // qualified or is past matching. During the active qualification phase
  // (greeting/qualifying/matching), the classifier has a high false-positive
  // rate on budget statements like "around 2.5M" — Haiku flags them as
  // negotiation even when the lead is just stating their budget. Sonnet's
  // system prompt already instructs it to call escalate_to_human for true
  // negotiation, so the agent loop handles the genuine cases correctly.
  // Once the lead is matched/booking, the classifier is much more accurate
  // because the conversation is firmly past budget elicitation.
  const skipNegotiationCheck =
    ctx.currentStep === "greeting" ||
    ctx.currentStep === "qualifying" ||
    ctx.currentStep === "matching";
  if (!skipNegotiationCheck) {
    const neg = await classifyNegotiation(inboundBody, { log });
    if (neg.category !== "ok") {
      await escalateConversation(db, ctx.conversationId, ctx.leadId);
      log.info("pre-check escalation category", {
        conversation_id: ctx.conversationId,
        category: neg.category,
      });
      return {
        shortCircuit: true,
        reason: "negotiation",
        replyTemplateKey: "human_handoff_ack",
      };
    }
  }

  // Step 9: prompt injection
  const inj = await classifyInjection(inboundBody, { log });
  if (inj.injection) {
    log.warn("pre-check injection attempt", { conversation_id: ctx.conversationId });
    return {
      shortCircuit: true,
      reason: "prompt_injection",
      replyTemplateKey: "human_handoff_ack",
    };
  }

  // Step 10 (G11 right-to-erasure): deletion request -> queue in #admin
  // Slack channel for Sai's approval; do NOT auto-delete. Returns silent
  // so the lead doesn't get an automated reply confirming deletion.
  const del = await classifyDeletionRequest(inboundBody, { log });
  if (del.deletion_request) {
    log.warn("pre-check deletion request detected", {
      conversation_id: ctx.conversationId,
    });
    await queueDeletionForAdminApproval(db, ctx, inboundBody, log);
    return {
      shortCircuit: true,
      reason: "negotiation",
      replyTemplateKey: "human_handoff_ack",
    };
  }

  return { shortCircuit: false };
}

async function queueDeletionForAdminApproval(
  db: Database,
  ctx: AgentContext,
  inboundBody: string,
  log: Logger,
): Promise<void> {
  // Look up the admin channel id and lead phone from the brokerage.
  const brokerageRows = await db
    .select({ adminChannelId: brokerages.slackAdminChannelId })
    .from(brokerages)
    .where(sql`${brokerages.id} = ${ctx.brokerageId}`)
    .limit(1);
  const adminChannelId = brokerageRows[0]?.adminChannelId;
  const leadRows = await db
    .select({ phone: leads.phone, name: leads.name })
    .from(leads)
    .where(sql`${leads.id} = ${ctx.leadId}`)
    .limit(1);

  await writeAudit(db, {
    brokerageId: ctx.brokerageId,
    eventType: "pii_deletion_requested",
    actor: "system",
    targetLeadId: ctx.leadId,
    targetConversationId: ctx.conversationId,
    metadata: { excerpt: inboundBody.slice(0, 200) },
  });

  if (!adminChannelId) {
    log.warn("deletion request: no admin channel configured", {
      conversation_id: ctx.conversationId,
    });
    return;
  }
  try {
    await postToChannel({
      channelId: adminChannelId,
      text: `PII deletion request from ${leadRows[0]?.name ?? "Anonymous"} (${leadRows[0]?.phone ?? "?"})`,
      blocks: [
        {
          type: "header",
          text: { type: "plain_text", text: "PII deletion request" },
        },
        {
          type: "section",
          fields: [
            {
              type: "mrkdwn",
              text: `*Lead*\n${leadRows[0]?.name ?? "Anonymous"}\n${leadRows[0]?.phone ?? ""}`,
            },
            {
              type: "mrkdwn",
              text: `*Excerpt*\n${inboundBody.slice(0, 280)}`,
            },
          ],
        },
        {
          type: "actions",
          block_id: `pii_deletion_${ctx.leadId}`,
          elements: [
            {
              type: "button",
              style: "primary",
              text: { type: "plain_text", text: "Approve deletion" },
              value: ctx.leadId,
              action_id: `pii_approve:${ctx.leadId}`,
              confirm: {
                title: { type: "plain_text", text: "Confirm" },
                text: {
                  type: "plain_text",
                  text: "This anonymizes phone+name and redacts every message body. Cannot be undone.",
                },
                confirm: { type: "plain_text", text: "Yes, delete" },
                deny: { type: "plain_text", text: "Cancel" },
              },
            },
            {
              type: "button",
              style: "danger",
              text: { type: "plain_text", text: "Reject" },
              value: ctx.leadId,
              action_id: `pii_reject:${ctx.leadId}`,
            },
          ],
        },
      ],
      log,
    });
  } catch (err) {
    log.error("deletion request: slack post failed", {
      conversation_id: ctx.conversationId,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function markOptedOut(db: Database, leadId: string, _reason: string): Promise<void> {
  await db.update(leads).set({ optedOut: true }).where(sql`${leads.id} = ${leadId}`);
}

async function escalateConversation(
  db: Database,
  conversationId: string,
  leadId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`UPDATE conversations
          SET current_handler = 'escalated', state = 'escalated', updated_at = now()
          WHERE id = ${conversationId}::uuid`,
    );
    await tx.execute(sql`UPDATE leads SET escalated = true WHERE id = ${leadId}::uuid`);
  });
}
