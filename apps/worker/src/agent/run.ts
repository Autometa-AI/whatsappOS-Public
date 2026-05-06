import type Anthropic from "@anthropic-ai/sdk";
import { type Database, brokerages, conversations, messages, sql } from "@whatsappos/db";
import { type AgentContext, type AgentResult, type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import { writeAudit } from "../lib/audit";
import {
  checkDailyAnthropicSpendCap,
  checkPerConversationHourlyCost,
  recordAnthropicCost,
} from "../lib/cost";
import { loadAgentContext } from "../lib/db";
import { captureEvent } from "../lib/posthog";
import { sendWhatsAppTwoPhase } from "../lib/twilio";
import { handleConsentGate } from "./consent";
import { normalizeInbound, persistDetectedLanguage } from "./input-normalize";
import { runPostChecks } from "./post-checks";
import { runPreChecks } from "./pre-checks";
import { buildMessages, buildSystemPrompt } from "./prompts";
import { dispatchTool } from "./tool-handlers";
import { TOOLS } from "./tools";

const MAX_TOOL_ITERATIONS = 6;

export interface RunAgentArgs {
  db: Database;
  log: Logger;
  conversationId: string;
  /** The freshly inserted inbound message id (so we can find its body + media). */
  messageId: string;
}

/**
 * Main agent loop. Per CLAUDE.md operational rule 9, every Anthropic call is
 * preceded by H1 (daily cap) and H2 (per-conversation hourly cap) checks.
 *
 * Flow:
 *   1. Load AgentContext via get_conversation_context RPC (H5).
 *   2. Read the freshly inserted inbound's body and media.
 *   3. Normalize input (language detect; voice/image deferred to stage 5).
 *   4. If current_step is awaiting_consent, run the consent gate. Otherwise
 *      run the 9-step pre-check chain.
 *   5. H1 + H2 cost cap checks.
 *   6. Build the system prompt + messages, call Anthropic with tools.
 *   7. Tool-use loop (max 6 iterations). recordAnthropicCost on every call.
 *   8. Run post-checks (layer 1 regex + after-hours stamp + audit fields).
 *   9. sendWhatsAppTwoPhase (H4).
 */
export async function runAgent(args: RunAgentArgs): Promise<AgentResult> {
  const env = getEnv();
  const { db, log, conversationId, messageId } = args;

  // 1. Load context
  const ctx = await loadAgentContext(db, conversationId);

  // 2. Pull the inbound row's body + media
  const inboundRows = await db
    .select({
      body: messages.body,
      mediaUrls: messages.mediaUrls,
      mediaTypes: messages.mediaTypes,
    })
    .from(messages)
    .where(sql`${messages.id} = ${messageId}`)
    .limit(1);
  const inbound = inboundRows[0];
  if (!inbound) {
    log.error("inbound message not found", { message_id: messageId });
    return { kind: "silent", reason: "missing_message" };
  }

  // 3. Normalize — Whisper transcription, Sonnet vision description.
  const normalized = await normalizeInbound({
    inboundMessageId: messageId,
    inboundBody: inbound.body,
    mediaUrls: inbound.mediaUrls,
    mediaTypes: inbound.mediaTypes,
    currentLanguage: ctx.language,
    listingsSnapshot: ctx.listingsSnapshot,
    brokerageId: ctx.brokerageId,
    conversationId: ctx.conversationId,
    db,
    log,
  });
  if (normalized.detectedLanguage !== ctx.language && normalized.languageConfidence >= 0.85) {
    await persistDetectedLanguage(
      db,
      ctx.leadId,
      normalized.detectedLanguage,
      normalized.languageConfidence,
    );
    ctx.language = normalized.detectedLanguage;
  }
  if (normalized.failed) {
    // Whisper or vision failure — escalate so a human can pick it up.
    log.warn("media handling failed; escalating", { conversation_id: ctx.conversationId });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // 4. Pre-checks ALWAYS run first — STOP regex, opted_out, ai_paused, and
  //    spam are compliance-critical and must execute regardless of consent
  //    state. The chain returns shortCircuit=true with reason='consent_pending'
  //    when the conversation is awaiting consent, at which point we route to
  //    the consent gate. (Bug previously: consent gate ran before pre-checks
  //    for new conversations, so STOP-as-first-message bypassed the STOP
  //    regex entirely.)
  const pre = await runPreChecks({
    ctx,
    inboundBody: normalized.effectiveBody,
    db,
    log,
  });
  if (pre.shortCircuit) {
    if (pre.reason === "consent_pending") {
      const route = await handleConsentGate({
        ctx,
        inboundBody: normalized.effectiveBody,
        db,
        log,
      });
      if (
        route.kind === "send_welcome" ||
        route.kind === "send_short_gate" ||
        route.kind === "ack_human" ||
        route.kind === "ack_opt_out"
      ) {
        return await sendTemplate(db, log, ctx, route.templateKey);
      }
      // route.kind === 'proceed_ai' — fall through into the agent loop after
      // refreshing context (consent.ts updated current_step/handler).
      const refreshed = await loadAgentContext(db, conversationId);
      Object.assign(ctx, refreshed);
    } else if (pre.replyTemplateKey) {
      return await sendTemplate(db, log, ctx, pre.replyTemplateKey);
    } else {
      return { kind: "silent", reason: pre.reason };
    }
  }

  // 5. H1 + H2 cost caps BEFORE invoking Sonnet
  const daily = await checkDailyAnthropicSpendCap(db, ctx.brokerageId);
  if (daily.exceeded) {
    log.warn("H1 daily cap exceeded", {
      brokerage_id: ctx.brokerageId,
      today_usd: daily.today_usd,
      cap_usd: daily.cap_usd,
    });
    await markAiPaused(db, ctx.brokerageId, "daily_spend_cap_hit");
    await writeAudit(db, {
      brokerageId: ctx.brokerageId,
      eventType: "daily_spend_cap_hit",
      actor: "system",
      targetConversationId: ctx.conversationId,
      metadata: { today_usd: daily.today_usd, cap_usd: daily.cap_usd },
    });
    captureEvent({
      brokerageId: ctx.brokerageId,
      event: "cap_hit",
      properties: {
        kind: "daily_spend",
        today_usd: daily.today_usd,
        cap_usd: daily.cap_usd,
      },
      log,
    });
    return await sendTemplate(db, log, ctx, "ai_outage_fallback", {
      kind: "fallback",
      reason: "cap_hit",
    });
  }
  const hourly = await checkPerConversationHourlyCost(db, ctx.conversationId);
  if (hourly.exceeded) {
    log.warn("H2 per-conv hourly cap exceeded", {
      conversation_id: ctx.conversationId,
      last_hour_usd: hourly.last_hour_usd,
      cap_usd: hourly.cap_usd,
    });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    await writeAudit(db, {
      brokerageId: ctx.brokerageId,
      eventType: "per_conversation_cap_hit",
      actor: "system",
      targetConversationId: ctx.conversationId,
      targetLeadId: ctx.leadId,
      metadata: { last_hour_usd: hourly.last_hour_usd, cap_usd: hourly.cap_usd },
    });
    captureEvent({
      brokerageId: ctx.brokerageId,
      event: "cap_hit",
      properties: {
        kind: "per_conversation",
        last_hour_usd: hourly.last_hour_usd,
        cap_usd: hourly.cap_usd,
      },
      log,
    });
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // 6. Build prompt + messages
  const systemPrompt = buildSystemPrompt({ ctx });
  const baseMessages = buildMessages({ ctx });

  // 7. Tool-use loop
  const toolListingsAccumulator: Array<{
    id: string;
    building?: string | null;
    priceAed?: number;
    sqft?: number | null;
  }> = [];
  const agentActionLog: Array<{ tool: string; input: unknown; output: unknown }> = [];

  const convMessages = [...baseMessages] as Anthropic.Messages.MessageParam[];
  let finalText = "";
  for (let iter = 0; iter < MAX_TOOL_ITERATIONS; iter++) {
    let response: Awaited<ReturnType<typeof callAnthropicWithRetry>>;
    try {
      response = await callAnthropicWithRetry(
        {
          model: env.ANTHROPIC_MODEL_BRAIN,
          max_tokens: 1024,
          system: systemPrompt,
          tools: TOOLS,
          messages: convMessages,
        },
        { log, maxRetries: 3 },
      );
    } catch (err) {
      // Anthropic 3x retry exhausted — outage fallback chain (G8).
      log.error("anthropic call failed after retries", {
        conversation_id: ctx.conversationId,
        err: err instanceof Error ? err.message : String(err),
      });
      return await handleAnthropicOutage(db, log, ctx);
    }

    // Track cost on each call
    if (response.usage) {
      await recordAnthropicCost(db, {
        brokerageId: ctx.brokerageId,
        conversationId: ctx.conversationId,
        model: env.ANTHROPIC_MODEL_BRAIN,
        inputTokens: response.usage.input_tokens,
        outputTokens: response.usage.output_tokens,
      });
    }

    if (response.stop_reason === "tool_use") {
      const toolUses = response.content.filter(
        (c): c is Anthropic.Messages.ToolUseBlock => c.type === "tool_use",
      );
      // Append assistant turn (it must include the tool_use blocks).
      convMessages.push({
        role: "assistant",
        content: response.content as Anthropic.Messages.ContentBlock[],
      });

      const toolResults: Anthropic.Messages.ToolResultBlockParam[] = [];
      for (const tu of toolUses) {
        const out = await dispatchTool(tu.name, (tu.input ?? {}) as Record<string, unknown>, {
          db,
          agentContext: ctx,
        });
        agentActionLog.push({ tool: tu.name, input: tu.input, output: out });
        // If the dispatcher returned listings, capture them for grounding.
        const maybe = out as {
          listings?: Array<{
            id: string;
            building?: string | null;
            priceAed?: number | string;
            sqft?: number | null;
          }>;
        };
        if (Array.isArray(maybe?.listings)) {
          for (const l of maybe.listings) {
            toolListingsAccumulator.push({
              id: String(l.id),
              building: l.building ?? null,
              priceAed: l.priceAed != null ? Number(l.priceAed) : undefined,
              sqft: l.sqft ?? null,
            });
          }
        }
        toolResults.push({
          type: "tool_result",
          tool_use_id: tu.id,
          content: JSON.stringify(out),
        });
      }
      convMessages.push({ role: "user", content: toolResults });

      // Special-case: escalate_to_human is terminal — no more agent loop.
      if (toolUses.some((tu) => tu.name === "escalate_to_human")) {
        return await sendTemplate(db, log, ctx, "human_handoff_ack");
      }
      continue;
    }

    if (response.stop_reason === "end_turn" || response.stop_reason === "max_tokens") {
      const textBlock = response.content.find(
        (c): c is Anthropic.Messages.TextBlock => c.type === "text",
      );
      finalText = textBlock?.text ?? "";
      break;
    }

    log.warn("unexpected stop_reason; ending loop", {
      stop_reason: response.stop_reason,
      conversation_id: ctx.conversationId,
    });
    break;
  }

  if (!finalText) {
    log.warn("agent loop produced no text; escalating", {
      conversation_id: ctx.conversationId,
    });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // 8. Post-checks (layer 1 regex + after-hours stamp + audit fields)
  const post = runPostChecks({
    ctx,
    body: finalText,
    toolListings: toolListingsAccumulator,
    log,
  });
  if (!post.ok) {
    log.warn("post-check failed; escalating", {
      conversation_id: ctx.conversationId,
      reason: post.reason,
    });
    await escalateConversation(db, ctx.conversationId, ctx.leadId);
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // 9. Two-phase outbound (H4)
  const sendResult = await sendWhatsAppTwoPhase(db, {
    conversationId: ctx.conversationId,
    toPhone: await getLeadPhone(db, ctx.leadId),
    body: post.body,
    groundedListingIds: post.groundedListingIds,
    agentActionJson: { tool_calls: agentActionLog },
    log,
  });
  return { kind: "replied", messageId: sendResult.messageId, twilioSid: sendResult.twilioSid };
}

/**
 * Anthropic outage fallback (product-design.md §2 G8).
 *
 *   1. Static template "ai_outage_fallback" via two-phase send.
 *   2. Mark conversation.current_step = 'ai_pending_recovery' and
 *      conversation.ai_outage_started_at if not already set.
 *   3. If outage has been running >5 min, escalate: set brokerages.ai_paused
 *      = true with reason='anthropic_outage', write audit_log(ai_paused),
 *      emit posthog outage_started. The ai-health cron will then probe
 *      Haiku on its 60s tick and auto-recover.
 */
async function handleAnthropicOutage(
  db: Database,
  log: Logger,
  ctx: AgentContext,
): Promise<AgentResult> {
  // Step 1: send the static template (also updates conversation state below).
  const templateResult = await sendTemplate(db, log, ctx, "ai_outage_fallback", {
    kind: "fallback",
    reason: "outage",
  });

  // Step 2: mark the conversation pending recovery.
  await db
    .update(conversations)
    .set({
      currentStep: "ai_pending_recovery",
      aiOutageStartedAt: sql`COALESCE(${conversations.aiOutageStartedAt}, now())`,
    })
    .where(sql`${conversations.id} = ${ctx.conversationId}`);

  // Step 3: if outage > 5 min old, pause the brokerage's AI.
  const startedRows = await db
    .select({ aiOutageStartedAt: conversations.aiOutageStartedAt })
    .from(conversations)
    .where(sql`${conversations.id} = ${ctx.conversationId}`)
    .limit(1);
  const startedAt = startedRows[0]?.aiOutageStartedAt;
  if (startedAt && Date.now() - startedAt.getTime() > 5 * 60 * 1000) {
    await markAiPaused(db, ctx.brokerageId, "anthropic_outage");
    await writeAudit(db, {
      brokerageId: ctx.brokerageId,
      eventType: "ai_paused",
      actor: "system",
      targetConversationId: ctx.conversationId,
      metadata: { reason: "anthropic_outage_5m" },
    });
    captureEvent({
      brokerageId: ctx.brokerageId,
      event: "outage_started",
      properties: { conversation_id: ctx.conversationId },
      log,
    });
    log.warn("anthropic outage >5 min — brokerage paused", {
      brokerage_id: ctx.brokerageId,
    });
  }
  return templateResult;
}

async function getLeadPhone(db: Database, leadId: string): Promise<string> {
  const rows = (await db.execute<{ phone: string }>(
    sql`SELECT phone FROM leads WHERE id = ${leadId}::uuid`,
  )) as unknown as Array<{ phone: string }>;
  const phone = rows[0]?.phone;
  if (!phone) throw new Error(`lead ${leadId} has no phone`);
  return phone;
}

async function markAiPaused(db: Database, brokerageId: string, reason: string): Promise<void> {
  await db
    .update(brokerages)
    .set({ aiPaused: true, aiPausedReason: reason, aiPausedAt: new Date() })
    .where(sql`${brokerages.id} = ${brokerageId}`);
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

interface AgentContextLite {
  conversationId: string;
  brokerageId: string;
  leadId: string;
  language: "en" | "ar" | "hi";
}

/**
 * Look up a templated body in message_templates and send it via the two-phase
 * sender. Falls back to a hardcoded English placeholder if no row exists yet
 * (the templates seed in stage 2 fills these with placeholders, real copy
 * comes from Sai later).
 */
async function sendTemplate(
  db: Database,
  log: Logger,
  ctx: AgentContextLite,
  templateKey: string,
  override?: AgentResult,
): Promise<AgentResult> {
  const rows = (await db.execute<{ body: string }>(
    sql`SELECT body FROM message_templates
        WHERE template_key = ${templateKey}
          AND brokerage_id = ${ctx.brokerageId}::uuid
          AND (language = ${ctx.language} OR language = 'en')
        ORDER BY (language = ${ctx.language}) DESC
        LIMIT 1`,
  )) as unknown as Array<{ body: string }>;
  const rawBody =
    rows[0]?.body ??
    PLACEHOLDER_TEMPLATES[templateKey] ??
    PLACEHOLDER_TEMPLATES.fallback ??
    "Sorry, something went wrong.";
  const body = await substituteTemplate(db, ctx.brokerageId, rawBody);
  const phone = await getLeadPhone(db, ctx.leadId);
  const result = await sendWhatsAppTwoPhase(db, {
    conversationId: ctx.conversationId,
    toPhone: phone,
    body,
    log,
  });
  if (override) return override;
  return { kind: "replied", messageId: result.messageId, twilioSid: result.twilioSid };
}

/**
 * Substitutes the {{brokerage_name}} and {{rera_permit}} placeholders that
 * appear in the welcome_consent_gate template. Other templates (viewing_*,
 * listing_status_changed, etc.) use placeholders the agent fills in directly
 * via tool calls; this helper only handles brokerage-level fields.
 */
async function substituteTemplate(
  db: Database,
  brokerageId: string,
  body: string,
): Promise<string> {
  if (!body.includes("{{")) return body;
  const rows = (await db.execute<{ name: string; rera_permit: string | null }>(
    sql`SELECT name, rera_permit FROM brokerages WHERE id = ${brokerageId}::uuid LIMIT 1`,
  )) as unknown as Array<{ name: string; rera_permit: string | null }>;
  const b = rows[0];
  if (!b) return body;
  return body
    .replaceAll("{{brokerage_name}}", b.name)
    .replaceAll("{{rera_permit}}", b.rera_permit ?? "");
}

const PLACEHOLDER_TEMPLATES: Record<string, string> = {
  welcome_consent_gate:
    "[PLACEHOLDER welcome_consent_gate] Hi! This is Dubai Sky Realty. Reply 1 for our AI receptionist or 2 to wait for a human agent.",
  welcome_consent_gate_short:
    "[PLACEHOLDER welcome_consent_gate_short] Quick check — reply 1 for AI or 2 for HUMAN.",
  opt_out_ack: "[PLACEHOLDER opt_out_ack] You're opted out. We won't message you again.",
  human_handoff_ack:
    "[PLACEHOLDER human_handoff_ack] Got it — a human agent will be in touch shortly.",
  ai_outage_fallback:
    "[PLACEHOLDER ai_outage_fallback] Thanks for reaching out. We're catching up and will respond shortly.",
  fallback: "[PLACEHOLDER] Sorry, something went wrong on our side. We'll follow up.",
};
