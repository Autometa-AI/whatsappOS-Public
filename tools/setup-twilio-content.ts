/**
 * tools/setup-twilio-content.ts
 *
 * One-time setup script: create the Twilio Content templates we use for
 * WhatsApp interactive messages (quick-reply buttons + list pickers).
 *
 * Each Content resource lives in Twilio under a friendly name + SID. We
 * reference them at send time via `contentSid` (see lib/twilio.ts
 * sendWhatsAppTwoPhase).
 *
 * Run:
 *   bun run tools/setup-twilio-content.ts
 *
 * The script is idempotent — if a Content with the same friendly_name
 * already exists, we reuse its SID and do not create a duplicate.
 *
 * Output: a list of friendly_name → SID pairs. Add them to .env as:
 *   TWILIO_CONTENT_SID_WELCOME_MENU=HX...
 *   TWILIO_CONTENT_SID_BEDROOMS=HX...
 *   ...etc.
 *
 * Why Content API (vs sending freeform interactive directly): Twilio
 * pushes everyone toward Content resources, and using them means we can
 * later submit the same templates for Meta approval if we ever want to
 * send them OUTSIDE the 24h customer-service window (cold outreach).
 * Within the 24h window — our normal path — no approval is needed.
 *
 * Templates created here:
 *   - welcome_menu      : 3 quick-reply buttons (Start AI / Wait human / Stop)
 *   - bedrooms_picker   : list with 6 items (Studio, 1BR, ..., 5BR+)
 *   - financing_picker  : 3 quick-reply buttons (Cash / Mortgage / Both)
 *   - timeline_picker   : 3 quick-reply buttons (Within month / 1-3mo / Just looking)
 *   - viewing_confirm   : 3 quick-reply buttons (Yes / Show more / Talk to human)
 *
 * Dynamic-shape pickers (listings list, viewing slots list) are NOT
 * created here — those need 1-10 variable items per send, so we use
 * freeform interactive at runtime (see Phase 3).
 */

import { getEnv } from "@whatsappos/shared";

const env = getEnv();
const AUTH = `Basic ${Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString("base64")}`;
const CONTENT_BASE = "https://content.twilio.com/v1";

interface ContentTemplate {
  friendly_name: string;
  language: string;
  variables?: Record<string, string>;
  types: Record<string, unknown>;
}

const templates: ContentTemplate[] = [
  {
    friendly_name: "welcome_menu",
    language: "en",
    variables: { "1": "Dubai Sky Realty", "2": "12345" },
    types: {
      "twilio/quick-reply": {
        body: "Hi, this is *{{1}}* (RERA {{2}}). Our agents are with other clients right now, so I'll get you started.\n\nI'm the AI receptionist. Tap one to begin:",
        actions: [
          { id: "start_ai", title: "Start with AI" },
          { id: "wait_human", title: "Wait for agent" },
          { id: "opt_out", title: "Stop messaging" },
        ],
      },
    },
  },
  // welcome_menu_v2 — rewritten to be warmer + explain the AI's value
  // ("you never have to repeat yourself" hook). Per-broker feedback.
  // "aren't available" covers both off-hours AND with-other-clients
  // scenarios; v1's "with other clients" was wrong at 3 AM Friday.
  {
    friendly_name: "welcome_menu_v2",
    language: "en",
    variables: { "1": "Dubai Sky Realty", "2": "12345" },
    types: {
      "twilio/quick-reply": {
        body: "Hi! Thanks for reaching out to *{{1}}* (RERA {{2}}).\n\nOur agents aren't available right now, but we really appreciate you contacting us.\n\nWhile they free up, I'm the AI receptionist. I can answer questions about our listings, understand what you're looking for, and pass your requirements directly to an agent. When they take over, they pick up exactly where we left off so you never have to repeat yourself.\n\nTap one below to begin:",
        actions: [
          { id: "start_ai", title: "Chat with AI now" },
          { id: "wait_human", title: "Wait for an agent" },
          { id: "opt_out", title: "Stop messaging" },
        ],
      },
    },
  },
  // transaction_type_picker — buy / rent / off-plan. Replaces the
  // text "Are you looking to buy or rent?" question. Off-plan is the
  // third option per broker request (off-plan is ~40% of Dubai market).
  // For pilot 1 the off_plan tap routes to human escalation; full
  // off-plan flow (brochure auto-send, off_plan_projects table) lands
  // in a multi-session follow-up (see memory/off-plan-feature.md).
  {
    friendly_name: "transaction_type_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "Perfect. Let's narrow it down. What are you looking for?",
        actions: [
          { id: "buy_ready", title: "Buy a ready property" },
          { id: "rent", title: "Rent a place" },
          { id: "off_plan", title: "Off-plan project" },
        ],
      },
    },
  },
  {
    friendly_name: "bedrooms_picker",
    language: "en",
    types: {
      "twilio/list-picker": {
        body: "How many bedrooms are you looking for?",
        button: "Choose bedrooms",
        items: [
          { id: "studio", item: "Studio", description: "0 bedrooms" },
          { id: "1br", item: "1 bedroom" },
          { id: "2br", item: "2 bedrooms" },
          { id: "3br", item: "3 bedrooms" },
          { id: "4br", item: "4 bedrooms" },
          { id: "5br_plus", item: "5+ bedrooms" },
        ],
      },
    },
  },
  {
    friendly_name: "financing_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "How are you financing?",
        actions: [
          { id: "cash", title: "Cash" },
          { id: "mortgage", title: "Mortgage" },
          { id: "both", title: "Both / Unsure" },
        ],
      },
    },
  },
  {
    friendly_name: "timeline_picker",
    language: "en",
    types: {
      "twilio/quick-reply": {
        body: "When are you looking to move?",
        actions: [
          { id: "within_month", title: "Within a month" },
          { id: "one_to_three", title: "1-3 months" },
          { id: "just_looking", title: "Just exploring" },
        ],
      },
    },
  },
  {
    friendly_name: "viewing_confirm",
    language: "en",
    variables: { "1": "Marina Gate 1" },
    types: {
      "twilio/quick-reply": {
        body: "Want me to set up a viewing for *{{1}}*?",
        actions: [
          { id: "yes_viewing", title: "Yes, book it" },
          { id: "more_listings", title: "Show me others" },
          { id: "talk_human", title: "Talk to an agent" },
        ],
      },
    },
  },
  // Bedrooms v2 — adds "Flexible / Multiple" so leads who want a range
  // (e.g. "1 or 2 BR") can tap one tile that triggers a text follow-up.
  // The system prompt instructs the AI to ask which counts work and
  // parse the text reply. True multi-select would require WhatsApp Flows
  // (planned but out of pilot 1 scope).
  {
    friendly_name: "bedrooms_picker_v2",
    language: "en",
    types: {
      "twilio/list-picker": {
        body: "How many bedrooms are you looking for?",
        button: "Choose bedrooms",
        items: [
          { id: "studio", item: "Studio", description: "0 bedrooms" },
          { id: "1br", item: "1 bedroom" },
          { id: "2br", item: "2 bedrooms" },
          { id: "3br", item: "3 bedrooms" },
          { id: "4br", item: "4 bedrooms" },
          { id: "5br_plus", item: "5+ bedrooms" },
          { id: "flexible_bedrooms", item: "Flexible / Multiple", description: "I'd consider a range" },
        ],
      },
    },
  },
  ...makeViewingDateTemplates(),
  ...makeViewingTimeTemplates(),
];

/**
 * Viewing DATE picker — 7 fixed templates, one per item count (1..7).
 * The agent picks the template matching the number of dates Google
 * Calendar returns. Each item carries the ISO date as id, the
 * human label as title, slot count as description.
 *
 * Why fixed count templates: Twilio Content list-picker items are
 * structurally fixed at template-create time. The variable placeholders
 * fill text content but can't change the item count. So 7 templates
 * is the simplest reliable way to support 1-7 dynamic dates.
 */
function makeViewingDateTemplates(): ContentTemplate[] {
  const out: ContentTemplate[] = [];
  for (let count = 1; count <= 7; count++) {
    const items: Array<Record<string, string>> = [];
    const variables: Record<string, string> = {};
    for (let i = 1; i <= count; i++) {
      items.push({
        id: `{{${i}id}}`,
        item: `{{${i}title}}`,
        description: `{{${i}desc}}`,
      });
      // Defaults — overridden at send time via contentVariables.
      variables[`${i}id`] = `date_${i}`;
      variables[`${i}title`] = `Date ${i}`;
      variables[`${i}desc`] = "";
    }
    out.push({
      friendly_name: `viewing_date_picker_${count}`,
      language: "en",
      variables,
      types: {
        "twilio/list-picker": {
          body: "Which date works for the viewing?",
          button: "Choose a date",
          items,
        },
      },
    });
  }
  return out;
}

/**
 * Viewing TIME picker — 7 fixed templates, one per item count (1..7).
 * Same shape as date templates. Body mentions which date these times
 * are on (variable {{date_label}}).
 */
function makeViewingTimeTemplates(): ContentTemplate[] {
  const out: ContentTemplate[] = [];
  for (let count = 1; count <= 7; count++) {
    const items: Array<Record<string, string>> = [];
    const variables: Record<string, string> = { date_label: "the day" };
    for (let i = 1; i <= count; i++) {
      items.push({
        id: `{{${i}id}}`,
        item: `{{${i}title}}`,
        description: `{{${i}desc}}`,
      });
      variables[`${i}id`] = `time_${i}`;
      variables[`${i}title`] = `Time ${i}`;
      variables[`${i}desc`] = "";
    }
    out.push({
      friendly_name: `viewing_time_picker_${count}`,
      language: "en",
      variables,
      types: {
        "twilio/list-picker": {
          body: "Which time works on {{date_label}}?",
          button: "Choose a time",
          items,
        },
      },
    });
  }
  return out;
}

interface ListedContent {
  sid: string;
  friendly_name: string;
}

async function listExistingContent(): Promise<ListedContent[]> {
  const out: ListedContent[] = [];
  let url: string | null = `${CONTENT_BASE}/Content?PageSize=50`;
  while (url) {
    const resp = await fetch(url, { headers: { Authorization: AUTH } });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(`Twilio list Content failed: ${resp.status} ${body}`);
    }
    const json = (await resp.json()) as {
      contents?: ListedContent[];
      meta?: { next_page_url?: string };
    };
    if (json.contents) out.push(...json.contents);
    url = json.meta?.next_page_url ?? null;
  }
  return out;
}

async function createContent(t: ContentTemplate): Promise<string> {
  const resp = await fetch(`${CONTENT_BASE}/Content`, {
    method: "POST",
    headers: { Authorization: AUTH, "Content-Type": "application/json" },
    body: JSON.stringify(t),
  });
  if (!resp.ok) {
    const body = await resp.text();
    throw new Error(`Twilio create Content '${t.friendly_name}' failed: ${resp.status} ${body}`);
  }
  const json = (await resp.json()) as { sid: string };
  return json.sid;
}

(async () => {
  console.log("Listing existing Twilio Content templates...");
  const existing = await listExistingContent();
  const existingByName = new Map(existing.map((c) => [c.friendly_name, c.sid]));

  const results: Array<{ name: string; sid: string; created: boolean }> = [];
  for (const t of templates) {
    const found = existingByName.get(t.friendly_name);
    if (found) {
      console.log(`  ✓ reused  ${t.friendly_name}  ${found}`);
      results.push({ name: t.friendly_name, sid: found, created: false });
      continue;
    }
    const sid = await createContent(t);
    console.log(`  + created ${t.friendly_name}  ${sid}`);
    results.push({ name: t.friendly_name, sid, created: true });
  }

  console.log("\nAdd these to your .env:");
  console.log("");
  for (const r of results) {
    const envName = `TWILIO_CONTENT_SID_${r.name.toUpperCase()}`;
    console.log(`${envName}=${r.sid}`);
  }
  console.log("");
  console.log(`Done. Created ${results.filter((r) => r.created).length}, reused ${results.filter((r) => !r.created).length}.`);
})();
