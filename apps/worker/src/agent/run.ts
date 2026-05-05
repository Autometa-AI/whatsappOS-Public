import type Anthropic from "@anthropic-ai/sdk";
import { type Database, brokerages, messages, sql } from "@whatsappos/db";
import { type AgentResult, type Logger, getEnv } from "@whatsappos/shared";
import { callAnthropicWithRetry } from "../lib/anthropic";
import {
  checkDailyAnthropicSpendCap,
  checkPerConversationHourlyCost,
  recordAnthropicCost,
} from "../lib/cost";
import { loadAgentContext } from "../lib/db";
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

  // 3. Normalize
  const normalized = await normalizeInbound({
    inboundBody: inbound.body,
    mediaUrls: inbound.mediaUrls,
    mediaTypes: inbound.mediaTypes,
    currentLanguage: ctx.language,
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
  if (normalized.needsDeferredHandling) {
    // Voice/image — stage 5. For now reply with a polite stub via template.
    return await sendTemplate(db, log, ctx, "ai_outage_fallback");
  }

  // 4a. Consent gate (when current_step is awaiting_consent)
  if (ctx.currentStep === "awaiting_consent") {
    const route = await handleConsentGate({
      ctx,
      inboundBody: normalized.effectiveBody,
      db,
      log,
    });
    if (route.kind === "send_welcome" || route.kind === "send_short_gate") {
      return await sendTemplate(db, log, ctx, route.templateKey);
    }
    if (route.kind === "ack_human") {
      return await sendTemplate(db, log, ctx, route.templateKey);
    }
    if (route.kind === "ack_opt_out") {
      return await sendTemplate(db, log, ctx, route.templateKey);
    }
    // route.kind === 'proceed_ai' — fall through into the agent loop.
    // refresh ctx now that consent.ts updated current_step/handler
    const refreshed = await loadAgentContext(db, conversationId);
    Object.assign(ctx, refreshed);
  } else {
    // 4b. 9-step pre-check chain
    const pre = await runPreChecks({
      ctx,
      inboundBody: normalized.effectiveBody,
      db,
      log,
    });
    if (pre.shortCircuit) {
      if (pre.replyTemplateKey) {
        return await sendTemplate(db, log, ctx, pre.replyTemplateKey);
      }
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
    return await sendTemplate(db, log, ctx, "human_handoff_ack");
  }

  // 6. Build prompt + messages
  const systemPrompt = buildSystemPrompt({ ctx });
  const baseMessages = buildMessages({
    ctx,
    newInboundBody: normalized.effectiveBody,
  });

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
    const response = await callAnthropicWithRetry(
      {
        model: env.ANTHROPIC_MODEL_BRAIN,
        max_tokens: 1024,
        system: systemPrompt,
        tools: TOOLS,
        messages: convMessages,
      },
      { log, maxRetries: 3 },
    );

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
          AND (language = ${ctx.language} OR language = 'en')
        ORDER BY (language = ${ctx.language}) DESC
        LIMIT 1`,
  )) as unknown as Array<{ body: string }>;
  const body =
    rows[0]?.body ??
    PLACEHOLDER_TEMPLATES[templateKey] ??
    PLACEHOLDER_TEMPLATES.fallback ??
    "Sorry, something went wrong.";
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
