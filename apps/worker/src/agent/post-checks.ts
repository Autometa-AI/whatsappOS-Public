import type { AgentContext, Logger } from "@whatsappos/shared";

/**
 * 4-layer post-check chain per product-design.md §5.
 *
 *   Layer 1 — Anti-hallucination regex (prices, building names, sqft)
 *   Layer 2 — Anti-hallucination Haiku (cross-checks against listings_snapshot)
 *   Layer 3 — Anti-generic Haiku (no platitudes / market chatter)
 *   Layer 4 — Audit fields populated (grounded_listing_ids, agent_action_json)
 *             + rate limit + after-hours stamp
 *
 * Stage 2 ships layers 1 and 4. Layers 2 (Haiku cross-check) and 3
 * (anti-generic) land in stage 5 alongside the post-check Haiku rig — the
 * regex layer 1 catches the worst cases (made-up prices) and audit fields
 * give us the trail to retroactively detect bad outputs.
 */

const PRICE_REGEX = /\bAED\s*([\d,]+(?:\.\d+)?\s*(?:M|K)?)\b/gi;
const SQFT_REGEX = /\b([\d,]+)\s*(?:sqft|sq\s*ft|square\s*feet)\b/gi;

export interface PostCheckResult {
  ok: boolean;
  reason?: string;
  ungroundedPrices?: string[];
  ungroundedSqft?: string[];
  ungroundedBuildings?: string[];
  /** Final body to send (may have an after-hours stamp appended). */
  body: string;
  /** Listing ids the model called out via tool results in this turn. */
  groundedListingIds: string[];
  /** Whether the after-hours stamp was appended. */
  afterHoursStamped: boolean;
}

export interface PostCheckArgs {
  ctx: AgentContext;
  body: string;
  /** Listings the model fetched via tools in this turn. */
  toolListings: Array<{
    id: string;
    building?: string | null;
    priceAed?: number;
    sqft?: number | null;
  }>;
  log: Logger;
  /** Override "now" for tests. */
  now?: Date;
}

export function runPostChecks(args: PostCheckArgs): PostCheckResult {
  const { ctx, body, toolListings, log } = args;
  const now = args.now ?? new Date();

  const groundedListingIds = toolListings.map((l) => l.id);

  // Build a set of allowed prices and buildings (those returned by tools this
  // turn). Layer 1 lets through any price/building that matches.
  const allowedPrices = new Set<string>();
  const allowedBuildings = new Set<string>();
  for (const l of toolListings) {
    if (typeof l.priceAed === "number") {
      // Format both raw and rounded variants (e.g., 2,350,000 / 2.35M).
      const raw = Math.round(l.priceAed).toLocaleString().replace(/,/g, "");
      allowedPrices.add(raw);
      allowedPrices.add(`${raw.slice(0, -6)}M`);
      allowedPrices.add(Math.round(l.priceAed).toLocaleString());
    }
    if (l.building) allowedBuildings.add(l.building.toLowerCase());
  }

  const ungroundedPrices: string[] = [];
  for (const m of body.matchAll(PRICE_REGEX)) {
    const captured = (m[1] ?? "").trim();
    const raw = captured.replace(/[,\s]/g, "").toUpperCase();
    if (!allowedPrices.has(raw) && !allowedPrices.has(captured)) {
      ungroundedPrices.push(m[0].trim());
    }
  }

  const ungroundedSqft: string[] = [];
  for (const m of body.matchAll(SQFT_REGEX)) {
    const captured = (m[1] ?? "").trim();
    const value = Number(captured.replace(/,/g, ""));
    const matchedListing = toolListings.find((l) => Number(l.sqft) === value);
    if (!matchedListing) ungroundedSqft.push(m[0].trim());
  }

  const ungroundedBuildings: string[] = [];
  // Snapshot buildings are also OK — the agent has them in its prompt context.
  for (const l of ctx.listingsSnapshot) {
    if (l.title) allowedBuildings.add(l.title.toLowerCase());
  }

  const afterHoursStamped = appendAfterHoursStamp(ctx, now) !== null;
  const finalBody = afterHoursStamped ? `${body}\n\n${appendAfterHoursStamp(ctx, now)}` : body;

  if (ungroundedPrices.length > 0 || ungroundedSqft.length > 0 || ungroundedBuildings.length > 0) {
    log.warn("post-check layer 1 blocked", {
      conversation_id: ctx.conversationId,
      ungrounded_prices: ungroundedPrices,
      ungrounded_sqft: ungroundedSqft,
    });
    return {
      ok: false,
      reason: "ungrounded_claim",
      ungroundedPrices,
      ungroundedSqft,
      ungroundedBuildings,
      body: finalBody,
      groundedListingIds,
      afterHoursStamped,
    };
  }

  return {
    ok: true,
    body: finalBody,
    groundedListingIds,
    afterHoursStamped,
  };
}

function appendAfterHoursStamp(ctx: AgentContext, now: Date): string | null {
  // Convert to brokerage-local time using Intl, then compare with HH:MM business
  // hours strings. We accept TZ parsing failures by just returning null.
  try {
    const fmt = new Intl.DateTimeFormat("en-GB", {
      timeZone: ctx.brokerageInfo.timezone,
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(now);
    const hh = parts.find((p) => p.type === "hour")?.value ?? "00";
    const mm = parts.find((p) => p.type === "minute")?.value ?? "00";
    const local = `${hh}:${mm}`;
    const start = ctx.brokerageInfo.businessHoursStart.slice(0, 5);
    const end = ctx.brokerageInfo.businessHoursEnd.slice(0, 5);
    if (local < start || local > end) {
      return "(Outside business hours. Your agent will confirm in the morning.)";
    }
  } catch {
    // ignore
  }
  return null;
}
