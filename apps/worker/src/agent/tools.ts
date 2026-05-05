import type Anthropic from "@anthropic-ai/sdk";

/**
 * Tool definitions passed to Claude Sonnet 4.6 in `tools` parameter.
 * Per product-design.md §2: get_matching_listings, get_listing_details,
 * search_listings_semantic, get_brokerage_info, get_agent_info,
 * mark_qualified, escalate_to_human, schedule_followup.
 *
 * request_viewing and cancel_viewing are added in Stage 3 (booking flow).
 *
 * The tool inputs match the RPC argument shapes in product-design.md §3.
 * Output schemas are documented in tool-handlers.ts.
 */
export const TOOLS: Anthropic.Messages.Tool[] = [
  {
    name: "get_matching_listings",
    description:
      "Search the brokerage's active listings for ones matching the lead's qualification fields. Returns up to 5 ranked listings (best match first). Use this once you have at least area+bedrooms+budget. Do NOT invent listings; only use what this returns.",
    input_schema: {
      type: "object",
      properties: {
        area: {
          type: "string",
          description:
            "The Dubai area or community the lead is interested in (e.g., 'Dubai Marina', 'Downtown Dubai', 'Jumeirah Beach Residence'). Match the spelling the lead used.",
        },
        budget_min: {
          type: "number",
          description: "Lead's minimum budget in AED. Pass null if not stated.",
        },
        budget_max: {
          type: "number",
          description: "Lead's maximum budget in AED. Pass null if not stated.",
        },
        bedrooms: {
          type: "string",
          description:
            "Bedrooms count as a string ('1','2','3','4','studio'). Match the lead's preference.",
        },
        transaction: {
          type: "string",
          enum: ["sale", "rent"],
          description: "Whether the lead wants to buy or rent.",
        },
      },
      required: ["transaction"],
    },
  },
  {
    name: "get_listing_details",
    description:
      "Fetch full details for one listing (description, sqft, amenities, parking, photos, floor plan). Use this when the lead asks a question about a specific listing returned by get_matching_listings.",
    input_schema: {
      type: "object",
      properties: {
        listing_id: {
          type: "string",
          description: "The listing UUID from a previous tool result.",
        },
      },
      required: ["listing_id"],
    },
  },
  {
    name: "search_listings_semantic",
    description:
      "Free-text fuzzy search over listings using vector embeddings. Use when the lead's request is qualitative (e.g., 'something near the metro with a sea view') and structured filters won't capture it. Returns up to 5 listings.",
    input_schema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Natural language description of what the lead wants.",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "get_brokerage_info",
    description:
      "Fetch the brokerage's office hours, RERA permit, languages, and contact info. Use when the lead asks about who you are or how to verify the brokerage.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "get_agent_info",
    description:
      "Fetch one agent's name, languages, and specialty area. Use to identify the agent who will confirm a viewing.",
    input_schema: {
      type: "object",
      properties: { agent_id: { type: "string", description: "Agent UUID." } },
      required: ["agent_id"],
    },
  },
  {
    name: "mark_qualified",
    description:
      "Mark the lead as qualified. ONLY call this once you have ALL FIVE fields: budget (with budget_max >= 200000 AED), area, bedrooms, timeline (not 'just looking'), and financing. The system will reject the call if the threshold isn't met.",
    input_schema: {
      type: "object",
      properties: {
        budget_min: { type: "number" },
        budget_max: { type: "number" },
        area: { type: "string" },
        bedrooms: { type: "string" },
        timeline: { type: "string" },
        financing: { type: "string" },
      },
      required: ["budget_max", "area", "bedrooms", "timeline", "financing"],
    },
  },
  {
    name: "escalate_to_human",
    description:
      "Hand off to a human agent. Call this when (a) the lead asks for a human, (b) the lead is negotiating price, asking about market trends, mortgage, legal, or commission, (c) the lead is frustrated, (d) you don't have the data to answer accurately and would otherwise need to invent. NEVER answer questions you'd have to invent — escalate instead.",
    input_schema: {
      type: "object",
      properties: {
        reason: {
          type: "string",
          enum: [
            "lead_requested",
            "price_negotiation",
            "out_of_scope",
            "frustrated",
            "agent_loop_exceeded",
            "unknown_property",
            "unknown_detail",
            "market_trends",
            "transcription_failed",
          ],
        },
        summary: {
          type: "string",
          description: "One-sentence summary of the situation for the human picking this up.",
        },
      },
      required: ["reason", "summary"],
    },
  },
  {
    name: "schedule_followup",
    description:
      "Schedule a re-engagement message for later. Use when the lead has gone quiet but said something that suggests they'll be back (e.g., 'let me check with my partner'). Never schedule more than one follow-up per 24 hours.",
    input_schema: {
      type: "object",
      properties: {
        delay_hours: {
          type: "number",
          enum: [24, 48],
          description: "Hours from now to send the follow-up.",
        },
      },
      required: ["delay_hours"],
    },
  },
];
