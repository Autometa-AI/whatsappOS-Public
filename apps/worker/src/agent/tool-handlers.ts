import {
  type Database,
  agents,
  brokerages,
  followUpQueue,
  leads,
  listings,
  sql,
} from "@whatsappos/db";
import type { AgentContext } from "@whatsappos/shared";

/**
 * Tool dispatcher. Each handler receives the tool input + agent context and
 * returns a JSON-serializable result. Errors are returned as
 * `{ error: "..." }` so the model sees them and can recover; throwing here
 * would abort the agent loop.
 */
export interface ToolHandlerContext {
  db: Database;
  agentContext: AgentContext;
}

export type ToolHandler = (
  input: Record<string, unknown>,
  ctx: ToolHandlerContext,
) => Promise<unknown>;

export const TOOL_HANDLERS: Record<string, ToolHandler> = {
  get_matching_listings: async (input, ctx) => {
    const { area, budget_min, budget_max, bedrooms, transaction } = input as {
      area?: string;
      budget_min?: number | null;
      budget_max?: number | null;
      bedrooms?: string;
      transaction: "sale" | "rent";
    };
    const rows = (await ctx.db.execute(
      sql`SELECT * FROM get_matching_listings(
        ${ctx.agentContext.brokerageId}::uuid,
        ${area ?? null},
        ${budget_min ?? null},
        ${budget_max ?? null},
        ${bedrooms ?? null},
        ${transaction}
      )`,
    )) as unknown as Array<Record<string, unknown>>;
    // Normalize snake_case RPC output to the camelCase the rest of the
    // codebase expects (run.ts reads priceAed, post-checks reads sqft, etc).
    const listings = rows.map((r) => ({
      id: String(r.id),
      ref_no: r.ref_no,
      title: r.title,
      area: r.area,
      building: r.building,
      bedrooms: r.bedrooms,
      bathrooms: r.bathrooms,
      sqft: r.sqft == null ? null : Number(r.sqft),
      priceAed: r.price_aed == null ? null : Number(r.price_aed),
      transaction: r.transaction,
      status: r.status,
      description: r.description,
      match_score: r.match_score,
    }));
    return { listings };
  },

  get_listing_details: async (input, ctx) => {
    const { listing_id } = input as { listing_id: string };
    const rows = await ctx.db
      .select()
      .from(listings)
      .where(
        sql`${listings.id} = ${listing_id} AND ${listings.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    const listing = rows[0];
    if (!listing) return { error: "listing_not_found" };
    // Strip the embedding (large + opaque) before returning to the model.
    const { embedding: _embedding, ...rest } = listing;
    return rest;
  },

  search_listings_semantic: async (input, ctx) => {
    const { query } = input as { query: string };
    if (!query || query.length === 0) return { error: "query_required" };
    // Embedding lookup happens in Stage 5 when whisper/vision land. For now,
    // fall back to LIKE on title + description so the tool is usable end-to-end.
    const pattern = `%${query.replace(/[%_]/g, "\\$&")}%`;
    const rows = await ctx.db
      .select()
      .from(listings)
      .where(
        sql`${listings.brokerageId} = ${ctx.agentContext.brokerageId}
            AND ${listings.status} = 'active'
            AND (${listings.title} ILIKE ${pattern} OR ${listings.description} ILIKE ${pattern} OR ${listings.area} ILIKE ${pattern})`,
      )
      .limit(5);
    return { listings: rows.map(({ embedding: _e, ...rest }) => rest) };
  },

  get_brokerage_info: async (_input, ctx) => {
    const rows = await ctx.db
      .select()
      .from(brokerages)
      .where(sql`${brokerages.id} = ${ctx.agentContext.brokerageId}`)
      .limit(1);
    const b = rows[0];
    if (!b) return { error: "brokerage_not_found" };
    return {
      name: b.name,
      rera_permit: b.reraPermit,
      business_hours: `${b.businessHoursStart}–${b.businessHoursEnd} ${b.timezone}`,
      consent_mode: b.consentMode,
      languages: b.defaultLanguage,
    };
  },

  get_agent_info: async (input, ctx) => {
    const { agent_id } = input as { agent_id: string };
    const rows = await ctx.db
      .select({
        id: agents.id,
        name: agents.name,
        languages: agents.languages,
        active: agents.active,
      })
      .from(agents)
      .where(
        sql`${agents.id} = ${agent_id} AND ${agents.brokerageId} = ${ctx.agentContext.brokerageId}`,
      )
      .limit(1);
    const a = rows[0];
    if (!a) return { error: "agent_not_found" };
    return a;
  },

  mark_qualified: async (input, ctx) => {
    const { budget_min, budget_max, area, bedrooms, timeline, financing } = input as {
      budget_min?: number;
      budget_max: number;
      area: string;
      bedrooms: string;
      timeline: string;
      financing: string;
    };
    // G22 quality gate: budget_max >= 200000 AND timeline != 'just looking'
    if (budget_max < 200_000) {
      return {
        error: "below_quality_threshold",
        reason: "budget_max must be at least 200,000 AED to qualify",
      };
    }
    if (/just\s*looking/i.test(timeline)) {
      return {
        error: "below_quality_threshold",
        reason: "timeline 'just looking' does not qualify",
      };
    }
    await ctx.db
      .update(leads)
      .set({
        budgetMin: budget_min == null ? null : String(budget_min),
        budgetMax: String(budget_max),
        areaPreference: area,
        bedrooms,
        timeline,
        financing,
        qualificationStatus: "qualified",
      })
      .where(sql`${leads.id} = ${ctx.agentContext.leadId}`);
    return { qualified: true, lead_id: ctx.agentContext.leadId };
  },

  escalate_to_human: async (input, ctx) => {
    const { reason, summary } = input as { reason: string; summary: string };
    await ctx.db.transaction(async (tx) => {
      await tx.execute(
        sql`UPDATE conversations
            SET current_handler = 'escalated', state = 'escalated', updated_at = now()
            WHERE id = ${ctx.agentContext.conversationId}::uuid`,
      );
      await tx.execute(
        sql`UPDATE leads SET escalated = true WHERE id = ${ctx.agentContext.leadId}::uuid`,
      );
    });
    // The Slack alert and 6h AI silence land in Stage 3 alongside the booking
    // flow; for stage 2, marking the conversation as escalated is enough to
    // stop the agent loop on subsequent inbounds.
    return { escalated: true, reason, summary };
  },

  schedule_followup: async (input, ctx) => {
    const { delay_hours } = input as { delay_hours: 24 | 48 };
    if (delay_hours !== 24 && delay_hours !== 48) {
      return { error: "invalid_delay" };
    }
    const dueAt = new Date(Date.now() + delay_hours * 3600 * 1000);
    await ctx.db.insert(followUpQueue).values({
      conversationId: ctx.agentContext.conversationId,
      leadId: ctx.agentContext.leadId,
      dueAt,
      type: delay_hours === 24 ? "24h" : "48h",
    });
    return { scheduled: true, due_at: dueAt.toISOString() };
  },
};

export async function dispatchTool(
  toolName: string,
  input: Record<string, unknown>,
  ctx: ToolHandlerContext,
): Promise<unknown> {
  const handler = TOOL_HANDLERS[toolName];
  if (!handler) return { error: "unknown_tool", tool: toolName };
  try {
    return await handler(input, ctx);
  } catch (err) {
    return {
      error: "tool_failed",
      tool: toolName,
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
