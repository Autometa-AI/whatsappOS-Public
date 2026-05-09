/**
 * Seeds Dubai Sky Realty demo data: 1 brokerage, 3 agents, 5 listings.
 *
 * Idempotent: uses fixed UUIDs and ON CONFLICT DO NOTHING. Safe to re-run.
 *
 * Run with:
 *   set -a && source .env && set +a && bun run tools/seed-demo.ts
 *
 * Requires: DATABASE_URL and SEED_* env vars (see .env.example).
 *
 * Message templates are NOT seeded here — they require a voice-tone decision
 * with Sai and land in stage 2.
 */
import { createDb, sql } from "@whatsappos/db";
import { agents, brokerages, listings, messageTemplates } from "@whatsappos/db/schema";
import { createLogger, getEnv } from "@whatsappos/shared";

const env = getEnv();
const log = createLogger({ level: env.LOG_LEVEL, service: "seed" });

const BROKERAGE_ID = env.DEMO_BROKERAGE_ID;
const AGENT_IDS = {
  pranav: "00000000-0000-0000-0000-00000000a001",
  layla: "00000000-0000-0000-0000-00000000a002",
  rakesh: "00000000-0000-0000-0000-00000000a003",
} as const;
const LISTING_IDS = {
  marinaGate1: "00000000-0000-0000-0000-0000000001a1",
  marinaGate2: "00000000-0000-0000-0000-0000000001a2",
  baharJbr: "00000000-0000-0000-0000-0000000001a3",
  downtown: "00000000-0000-0000-0000-0000000001a4",
  businessBay: "00000000-0000-0000-0000-0000000001a5",
} as const;

async function main() {
  const db = createDb({ connectionString: env.DATABASE_URL, max: 2 });

  log.info("seeding brokerage", { id: BROKERAGE_ID, slug: env.DEMO_BROKERAGE_SLUG });
  await db
    .insert(brokerages)
    .values({
      id: BROKERAGE_ID,
      slug: env.DEMO_BROKERAGE_SLUG,
      name: "Dubai Sky Realty",
      twilioPhoneNumber: env.TWILIO_WHATSAPP_FROM,
      reraPermit: "12345",
      timezone: "Asia/Dubai",
      defaultLanguage: "en",
      consentMode: "always",
      slackWorkspaceId: "T00000000",
      slackLeadsChannelId: env.SLACK_LEADS_CHANNEL_ID,
      slackAdminChannelId: env.SLACK_ADMIN_CHANNEL_ID,
      brokerPhone: env.SEED_BROKER_PHONE,
      brokerSlackUserId: env.SEED_BROKER_SLACK_USER_ID,
      reraDisclosureRequired: true,
      dailyAnthropicSpendCapUsd: env.DEFAULT_DAILY_ANTHROPIC_SPEND_CAP_USD.toString(),
      perConversationHourlyCostCapUsd: env.DEFAULT_PER_CONVERSATION_HOURLY_COST_CAP_USD.toString(),
    })
    .onConflictDoNothing({ target: brokerages.id });

  log.info("seeding 3 agents");
  await db
    .insert(agents)
    .values([
      {
        id: AGENT_IDS.pranav,
        brokerageId: BROKERAGE_ID,
        name: "Pranav Sharma",
        phone: env.SEED_AGENT_PRANAV_PHONE,
        slackUserId: env.SEED_AGENT_PRANAV_SLACK_ID,
        notificationChannel: "slack",
        languages: ["en", "hi"],
        active: true,
      },
      {
        id: AGENT_IDS.layla,
        brokerageId: BROKERAGE_ID,
        name: "Layla Al-Mansouri",
        phone: env.SEED_AGENT_LAYLA_PHONE,
        slackUserId: env.SEED_AGENT_LAYLA_SLACK_ID,
        notificationChannel: "slack",
        languages: ["en", "ar"],
        active: true,
      },
      {
        id: AGENT_IDS.rakesh,
        brokerageId: BROKERAGE_ID,
        name: "Rakesh Iyer",
        phone: env.SEED_AGENT_RAKESH_PHONE,
        slackUserId: env.SEED_AGENT_RAKESH_SLACK_ID,
        notificationChannel: "slack",
        languages: ["en", "hi"],
        active: true,
      },
    ])
    .onConflictDoNothing({ target: agents.id });

  log.info("seeding 5 listings");
  await db
    .insert(listings)
    .values([
      {
        id: LISTING_IDS.marinaGate1,
        brokerageId: BROKERAGE_ID,
        refNo: "DSR-MG1-2BR-001",
        title: "Marina Gate 1 — 2 Bedroom",
        area: "Dubai Marina",
        building: "Marina Gate 1",
        bedrooms: "2",
        bathrooms: "2.5",
        sqft: 1280,
        priceAed: "2350000",
        transaction: "sale",
        status: "active",
        agentId: AGENT_IDS.pranav,
        description:
          "Two-bedroom apartment on a high floor in Marina Gate 1, partial marina view, fully fitted kitchen, covered parking, vacant on transfer.",
        amenities: { gym: true, pool: true, concierge: true, beach_access: false },
        parkingSpaces: 1,
        furnished: false,
      },
      {
        id: LISTING_IDS.marinaGate2,
        brokerageId: BROKERAGE_ID,
        refNo: "DSR-MG2-2BR-002",
        title: "Marina Gate 2 — 2 Bedroom (Sea View)",
        area: "Dubai Marina",
        building: "Marina Gate 2",
        bedrooms: "2",
        bathrooms: "3",
        sqft: 1410,
        priceAed: "2700000",
        transaction: "sale",
        status: "active",
        agentId: AGENT_IDS.layla,
        description:
          "Spacious two-bedroom in Marina Gate 2 with full sea view, upgraded finishes, two covered parking spots, ready to move in.",
        amenities: { gym: true, pool: true, concierge: true, beach_access: true },
        parkingSpaces: 2,
        furnished: false,
      },
      {
        id: LISTING_IDS.baharJbr,
        brokerageId: BROKERAGE_ID,
        refNo: "DSR-BAHAR-3BR-003",
        title: "Bahar (JBR) — 3 Bedroom",
        area: "Jumeirah Beach Residence",
        building: "Bahar 4",
        bedrooms: "3",
        bathrooms: "4",
        sqft: 2050,
        priceAed: "4200000",
        transaction: "sale",
        status: "active",
        agentId: AGENT_IDS.layla,
        description:
          "Three-bedroom apartment in Bahar 4 with direct beach access, full sea and Marina view, two parking spaces, chiller free.",
        amenities: { gym: true, pool: true, concierge: true, beach_access: true },
        parkingSpaces: 2,
        furnished: false,
      },
      {
        id: LISTING_IDS.downtown,
        brokerageId: BROKERAGE_ID,
        refNo: "DSR-DT-2BR-004",
        title: "Downtown Boulevard — 2 Bedroom",
        area: "Downtown Dubai",
        building: "Boulevard Central Tower 1",
        bedrooms: "2",
        bathrooms: "3",
        sqft: 1450,
        priceAed: "3100000",
        transaction: "sale",
        status: "active",
        agentId: AGENT_IDS.pranav,
        description:
          "Two-bedroom apartment with Burj Khalifa view in Boulevard Central, walking distance to Dubai Mall, includes one parking space.",
        amenities: { gym: true, pool: true, concierge: true, beach_access: false },
        parkingSpaces: 1,
        furnished: false,
      },
      {
        id: LISTING_IDS.businessBay,
        brokerageId: BROKERAGE_ID,
        refNo: "DSR-BB-1BR-005",
        title: "Business Bay Tower — 1 Bedroom (Rent)",
        area: "Business Bay",
        building: "Business Bay Tower",
        bedrooms: "1",
        bathrooms: "2",
        sqft: 780,
        priceAed: "95000",
        transaction: "rent",
        rentPeriod: "yearly",
        status: "active",
        agentId: AGENT_IDS.rakesh,
        description:
          "One-bedroom apartment in Business Bay Tower, canal view, fully furnished, available immediately, four cheques.",
        amenities: { gym: true, pool: true, concierge: false, beach_access: false },
        parkingSpaces: 1,
        furnished: true,
      },
    ])
    .onConflictDoNothing({ target: listings.id });

  log.info("seeding 13 message templates with PLACEHOLDER copy");
  // PLACEHOLDER copy — Sai will replace with real wording via SQL update.
  // The keys come from product-design.md §3.
  const placeholderTemplates: Array<{ key: string; body: string }> = [
    {
      key: "welcome_consent_gate",
      body: "Hi, this is *{{brokerage_name}}* (RERA {{rera_permit}}). Our agents are with other clients right now, so I'll get you started.\n\nI'm the AI receptionist. I'll quickly capture what you're looking for, area, budget, bedrooms, timeline, and pull up matching listings from our inventory. The moment an agent is free, they take over.\n\nReply *1* to start with me now (faster).\n\nReply *2* to wait for a human agent.\n\nReply *STOP* at any time to opt out.",
    },
    {
      key: "welcome_consent_gate_short",
      body: "Reply *1* to start with me, or *2* to wait for a human.",
    },
    {
      key: "opt_out_ack",
      body: "[PLACEHOLDER opt_out_ack] You're opted out. We won't message you again from this number.",
    },
    {
      key: "human_handoff_ack",
      body: "Got it. I'll pass this to one of our agents and they'll be in touch with you shortly.",
    },
    {
      key: "viewing_proposed",
      body: "[PLACEHOLDER viewing_proposed] I've asked {{agent_name}} to confirm the viewing. You'll hear back shortly.",
    },
    {
      key: "viewing_confirmed",
      body: "[PLACEHOLDER viewing_confirmed] {{agent_name}} confirmed: {{listing_title}} on {{scheduled_at}}.",
    },
    {
      key: "viewing_cancelled_by_lead",
      body: "[PLACEHOLDER viewing_cancelled_by_lead] No problem — viewing cancelled. Want to reschedule?",
    },
    {
      key: "viewing_cancelled_by_agent",
      body: "[PLACEHOLDER viewing_cancelled_by_agent] {{agent_name}} can't make {{scheduled_at}}. Suggest a new time?",
    },
    {
      key: "listing_status_changed",
      body: "[PLACEHOLDER listing_status_changed] Quick update — {{listing_title}} is no longer available. Here are similar options.",
    },
    {
      key: "ai_outage_fallback",
      body: "[PLACEHOLDER ai_outage_fallback] Thanks for reaching out! I'm catching up on a high volume of messages and will respond shortly.",
    },
    {
      key: "after_hours_stamp",
      body: "[PLACEHOLDER after_hours_stamp] (After-hours — your agent will confirm in the morning.)",
    },
    {
      key: "followup_24h",
      body: "[PLACEHOLDER followup_24h] Hi again — circling back on the listing you asked about. Still interested?",
    },
    {
      key: "followup_48h",
      body: "[PLACEHOLDER followup_48h] Following up one more time. Reply STOP to opt out, or let me know if you'd like to schedule a viewing.",
    },
  ];
  await db
    .insert(messageTemplates)
    .values(
      placeholderTemplates.map(({ key, body }) => ({
        brokerageId: BROKERAGE_ID,
        templateKey: key,
        language: "en" as const,
        body,
      })),
    )
    .onConflictDoNothing({
      target: [
        messageTemplates.brokerageId,
        messageTemplates.templateKey,
        messageTemplates.language,
      ],
    });

  // Verify counts
  const [{ count: brokerageCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(brokerages)
    .where(sql`${brokerages.id} = ${BROKERAGE_ID}`);
  const [{ count: agentCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(agents)
    .where(sql`${agents.brokerageId} = ${BROKERAGE_ID}`);
  const [{ count: listingCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(listings)
    .where(sql`${listings.brokerageId} = ${BROKERAGE_ID}`);

  const [{ count: templateCount }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(messageTemplates)
    .where(sql`${messageTemplates.brokerageId} = ${BROKERAGE_ID}`);

  log.info("seed complete", {
    brokerages: brokerageCount,
    agents: agentCount,
    listings: listingCount,
    templates: templateCount,
  });

  process.exit(
    brokerageCount === 1 && agentCount === 3 && listingCount === 5 && templateCount >= 13 ? 0 : 1,
  );
}

main().catch((err) => {
  log.error("seed failed", { err: err instanceof Error ? err.message : String(err) });
  process.exit(1);
});
