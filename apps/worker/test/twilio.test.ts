import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetTwilioClient, sendWhatsAppTwoPhase } from "../src/lib/twilio";

const baseEnv = {
  DATABASE_URL: "postgres://u:p@h:5432/db",
  SUPABASE_URL: "https://abc.supabase.co",
  SUPABASE_SERVICE_ROLE_KEY: "eyJabc",
  ANTHROPIC_API_KEY: "sk-ant-x",
  TWILIO_ACCOUNT_SID: "ACx",
  TWILIO_AUTH_TOKEN: "tok",
  TWILIO_WHATSAPP_FROM: "whatsapp:+14155238886",
  REDIS_URL: "rediss://default:p@h.upstash.io:6379",
  SLACK_BOT_TOKEN: "xoxb-x",
  SLACK_SIGNING_SECRET: "sec",
  SLACK_LEADS_CHANNEL_ID: "C123",
  SLACK_ADMIN_CHANNEL_ID: "C456",
};

interface FakeRow {
  id: string;
  status: string;
  twilioSid: string | null;
}

function fakeDb() {
  const rows: FakeRow[] = [];
  let nextId = 1;
  const calls: { kind: string; values?: unknown; sets?: unknown }[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: minimal Drizzle facsimile for unit test
  const db: any = {
    rows,
    calls,
    insert: () => ({
      values: (values: Partial<FakeRow>) => ({
        returning: async () => {
          const id = `m_${nextId++}`;
          const row: FakeRow = { id, status: values.status ?? "sent", twilioSid: null };
          rows.push(row);
          calls.push({ kind: "insert", values });
          return [{ id }];
        },
      }),
    }),
    update: () => ({
      set: (sets: Partial<FakeRow>) => ({
        where: async () => {
          const r = rows[rows.length - 1];
          if (r) Object.assign(r, sets);
          calls.push({ kind: "update", sets });
        },
      }),
    }),
  };
  return db;
}

function fakeTwilio(handler: () => Promise<{ sid: string }>) {
  return {
    messages: {
      create: () => handler(),
    },
  } as never;
}

describe("sendWhatsAppTwoPhase", () => {
  beforeEach(() => {
    for (const [k, v] of Object.entries(baseEnv)) process.env[k] = v;
    resetTwilioClient();
  });
  afterEach(() => vi.restoreAllMocks());

  it("happy path: pending → sent with sid", async () => {
    const db = fakeDb();
    const client = fakeTwilio(async () => ({ sid: "SMabc123" }));
    const out = await sendWhatsAppTwoPhase(db, {
      conversationId: "c1",
      toPhone: "+971500000000",
      body: "hello",
      client,
    });
    expect(out.twilioSid).toBe("SMabc123");
    expect(db.rows[0]).toEqual({ id: out.messageId, status: "sent", twilioSid: "SMabc123" });
    // First call inserts pending, then update flips to sent.
    expect(db.calls[0]?.kind).toBe("insert");
    expect((db.calls[0]?.values as { status: string }).status).toBe("pending");
    expect(db.calls.at(-1)?.kind).toBe("update");
  });

  it("twilio failure flips status to failed and rethrows", async () => {
    const db = fakeDb();
    const client = fakeTwilio(async () => {
      throw new Error("twilio 500 internal");
    });
    await expect(
      sendWhatsAppTwoPhase(db, {
        conversationId: "c1",
        toPhone: "+971500000000",
        body: "hello",
        client,
      }),
    ).rejects.toThrow(/twilio 500/);
    expect(db.rows[0]?.status).toBe("failed");
    expect(db.rows[0]?.twilioSid).toBeNull();
  });

  it("normalizes a bare phone to whatsapp: prefix", async () => {
    const db = fakeDb();
    let calledTo: string | undefined;
    const client = {
      messages: {
        create: async (params: { to: string }) => {
          calledTo = params.to;
          return { sid: "SMx" };
        },
      },
    } as never;
    await sendWhatsAppTwoPhase(db, {
      conversationId: "c1",
      toPhone: "+971500000000",
      body: "hi",
      client,
    });
    expect(calledTo).toBe("whatsapp:+971500000000");
  });
});
