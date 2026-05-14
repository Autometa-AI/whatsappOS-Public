import { describe, expect, it, vi } from "vitest";
import {
  type NotificationChannel,
  notifyAgentViewingCancelled,
  notifyAgentViewingRequest,
  notifyLeadEscalation,
  notifyOperationalAlert,
  notifyPiiDeletionRequest,
} from "../src/lib/notifications";

/**
 * Unit tests for the notifications.ts routing logic. The Slack senders
 * (postToChannel + sendViewingConfirmationDm) are mocked; we just want
 * to assert that the routing decision is correct for each
 * notification_channel value.
 */

vi.mock("../src/lib/slack", () => ({
  postToChannel: vi.fn(async () => ({ channel: "C123", ts: "1.0" })),
  sendViewingConfirmationDm: vi.fn(async () => ({ channel: "U_AGENT", ts: "1.0" })),
}));

import { postToChannel, sendViewingConfirmationDm } from "../src/lib/slack";

const mockedPostToChannel = vi.mocked(postToChannel);
const mockedSendViewingConfirmationDm = vi.mocked(sendViewingConfirmationDm);

function fakeDb() {
  return {
    insert: () => ({
      values: async () => undefined,
    }),
  } as unknown as Parameters<typeof notifyLeadEscalation>[0]["db"];
}

function makeRouting(channel: NotificationChannel) {
  return {
    brokerageId: "00000000-0000-0000-0000-000000000001",
    notificationChannel: channel,
    slackLeadsChannelId: "C_LEADS",
    slackAdminChannelId: "C_ADMIN",
    brokerPhone: "+971500000000",
  };
}

const ESCALATION_ARGS = (channel: NotificationChannel) => ({
  db: fakeDb(),
  routing: makeRouting(channel),
  reason: "test",
  text: "Lead needs a human",
  blocks: [{ type: "section", text: { type: "mrkdwn", text: "hi" } }],
});

const PII_ARGS = (channel: NotificationChannel) => ({
  db: fakeDb(),
  routing: makeRouting(channel),
  text: "PII deletion",
  blocks: [{ type: "section", text: { type: "mrkdwn", text: "hi" } }],
});

const OPS_ARGS = (channel: NotificationChannel) => ({
  db: fakeDb(),
  routing: makeRouting(channel),
  destination: "leads" as const,
  text: "Cost spike",
});

const VIEWING_ARGS = (channel: NotificationChannel) => ({
  db: fakeDb(),
  routing: makeRouting(channel),
  agent: {
    id: "00000000-0000-0000-0000-000000000010",
    name: "Layla",
    phone: "+971500000002",
    slackUserId: "U_LAYLA",
  },
  viewing: { id: "v1", scheduledAt: new Date("2026-06-01T14:00:00Z") },
  listing: {
    title: "Marina Promenade 2BR",
    area: "Dubai Marina",
    priceAed: 3_500_000,
    transaction: "sale" as const,
  },
  lead: { name: "Ahmed", phone: "+971500000099" },
  timezone: "Asia/Dubai",
});

const CANCEL_ARGS = (channel: NotificationChannel) => ({
  db: fakeDb(),
  routing: makeRouting(channel),
  agent: {
    id: "00000000-0000-0000-0000-000000000010",
    phone: "+971500000002",
    slackUserId: "U_LAYLA",
  },
  text: "Lead cancelled",
});

describe("notifyLeadEscalation", () => {
  it("routes to Slack when channel='slack'", async () => {
    mockedPostToChannel.mockClear();
    await notifyLeadEscalation(ESCALATION_ARGS("slack"));
    expect(mockedPostToChannel).toHaveBeenCalledTimes(1);
    expect(mockedPostToChannel.mock.calls[0]?.[0].channelId).toBe("C_LEADS");
  });

  it("does NOT call Slack when channel='whatsapp'", async () => {
    mockedPostToChannel.mockClear();
    await notifyLeadEscalation(ESCALATION_ARGS("whatsapp"));
    expect(mockedPostToChannel).not.toHaveBeenCalled();
  });

  it("calls Slack ONCE when channel='both' (Day 1; Day 4 wires WA too)", async () => {
    mockedPostToChannel.mockClear();
    await notifyLeadEscalation(ESCALATION_ARGS("both"));
    expect(mockedPostToChannel).toHaveBeenCalledTimes(1);
  });

  it("does NOT call Slack when channel='none'", async () => {
    mockedPostToChannel.mockClear();
    await notifyLeadEscalation(ESCALATION_ARGS("none"));
    expect(mockedPostToChannel).not.toHaveBeenCalled();
  });
});

describe("notifyPiiDeletionRequest", () => {
  it("routes to Slack ADMIN channel when channel='slack'", async () => {
    mockedPostToChannel.mockClear();
    await notifyPiiDeletionRequest(PII_ARGS("slack"));
    expect(mockedPostToChannel).toHaveBeenCalledTimes(1);
    expect(mockedPostToChannel.mock.calls[0]?.[0].channelId).toBe("C_ADMIN");
  });

  it("does not call Slack when channel='whatsapp'", async () => {
    mockedPostToChannel.mockClear();
    await notifyPiiDeletionRequest(PII_ARGS("whatsapp"));
    expect(mockedPostToChannel).not.toHaveBeenCalled();
  });
});

describe("notifyOperationalAlert", () => {
  it("routes to slack_leads_channel when destination='leads'", async () => {
    mockedPostToChannel.mockClear();
    await notifyOperationalAlert(OPS_ARGS("slack"));
    expect(mockedPostToChannel.mock.calls[0]?.[0].channelId).toBe("C_LEADS");
  });

  it("routes to slack_admin_channel when destination='admin'", async () => {
    mockedPostToChannel.mockClear();
    await notifyOperationalAlert({ ...OPS_ARGS("slack"), destination: "admin" });
    expect(mockedPostToChannel.mock.calls[0]?.[0].channelId).toBe("C_ADMIN");
  });
});

describe("notifyAgentViewingRequest", () => {
  it("calls sendViewingConfirmationDm when channel='slack'", async () => {
    mockedSendViewingConfirmationDm.mockClear();
    const r = await notifyAgentViewingRequest(VIEWING_ARGS("slack"));
    expect(mockedSendViewingConfirmationDm).toHaveBeenCalledTimes(1);
    expect(r.delivered.find((d) => d.channel === "slack")).toBeDefined();
  });

  it("returns wa_branch_not_yet_wired_day4 when channel='whatsapp'", async () => {
    mockedSendViewingConfirmationDm.mockClear();
    const r = await notifyAgentViewingRequest(VIEWING_ARGS("whatsapp"));
    expect(mockedSendViewingConfirmationDm).not.toHaveBeenCalled();
    const skipped = r.skipped.find((s) => s.channel === "whatsapp");
    expect(skipped?.reason).toBe("wa_branch_not_yet_wired_day4");
  });

  it("skips Slack with descriptive reason when agent has no slack_user_id", async () => {
    mockedSendViewingConfirmationDm.mockClear();
    const args = VIEWING_ARGS("slack");
    args.agent.slackUserId = null;
    const r = await notifyAgentViewingRequest(args);
    expect(mockedSendViewingConfirmationDm).not.toHaveBeenCalled();
    expect(r.skipped[0]?.reason).toBe("agent has no slack_user_id");
  });
});

describe("notifyAgentViewingCancelled", () => {
  it("calls postToChannel with the agent's Slack user id when channel='slack'", async () => {
    mockedPostToChannel.mockClear();
    await notifyAgentViewingCancelled(CANCEL_ARGS("slack"));
    expect(mockedPostToChannel).toHaveBeenCalledTimes(1);
    expect(mockedPostToChannel.mock.calls[0]?.[0].channelId).toBe("U_LAYLA");
  });

  it("skips silently when agent has no slack_user_id and channel='slack'", async () => {
    mockedPostToChannel.mockClear();
    const args = CANCEL_ARGS("slack");
    args.agent.slackUserId = null;
    await notifyAgentViewingCancelled(args);
    expect(mockedPostToChannel).not.toHaveBeenCalled();
  });
});
