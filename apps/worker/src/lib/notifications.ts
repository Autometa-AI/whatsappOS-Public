import { type Database, auditLog, brokerages, eq, sql } from "@whatsappos/db";
import type { Logger } from "@whatsappos/shared";
import { postToChannel, sendViewingConfirmationDm } from "./slack";

/**
 * Notification routing — the front door for every operator-facing message
 * the system sends. Each brokerage has a `notification_channel` setting
 * ('slack' | 'whatsapp' | 'both' | 'none') and these helpers route
 * accordingly.
 *
 * Per locked design decision #8 (2026-05-15), the system is migrating from
 * Slack to WhatsApp for all 4 notification flows. This file is the
 * abstraction that makes the migration safe and per-brokerage:
 *
 *   - 'slack'    → existing Slack code paths, behavior unchanged
 *   - 'whatsapp' → Twilio Content templates (WIRED in Day 4 of the rip-out;
 *                  Day 1 logs + audit-logs and returns)
 *   - 'both'     → fire BOTH paths (used during a single brokerage's
 *                  transition window, typically a week or two)
 *   - 'none'     → audit-logged only, no message sent (test envs)
 *
 * The 5 functions in this file map to the 4 notification categories from
 * the audit:
 *
 *   A. Agent-facing viewing-confirm DM     → notifyAgentViewingRequest
 *      (the only category with interactive buttons — Confirm / Reschedule
 *       / Reject / Reassign)
 *   B. Lead escalation alerts              → notifyLeadEscalation
 *      (rich card posted to leads channel / broker phone)
 *   C. PII deletion approval queue         → notifyPiiDeletionRequest
 *      (Approve / Hold buttons — admin-only)
 *   D. Operational broker alerts (text)    → notifyOperationalAlert
 *      (cost spike, AI paused, viewing timeout, daily report)
 *
 * Plus one extra:
 *   E. Agent-facing cancellation alert     → notifyAgentViewingCancelled
 *      (lead cancelled the viewing — the agent should know but no buttons)
 *
 * See ARCHITECTURE.md § Notification routing.
 */

export type NotificationChannel = "slack" | "whatsapp" | "both" | "none";

interface BrokerageRouting {
  brokerageId: string;
  notificationChannel: NotificationChannel;
  slackLeadsChannelId: string | null;
  slackAdminChannelId: string | null;
  brokerPhone: string | null;
}

/**
 * Resolve a brokerage's notification routing config. Cached per call;
 * callers should pass the routing through if they already have it
 * loaded to avoid the round-trip.
 */
export async function resolveBrokerageRouting(
  db: Database,
  brokerageId: string,
): Promise<BrokerageRouting | null> {
  const rows = await db
    .select({
      brokerageId: brokerages.id,
      notificationChannel: brokerages.notificationChannel,
      slackLeadsChannelId: brokerages.slackLeadsChannelId,
      slackAdminChannelId: brokerages.slackAdminChannelId,
      brokerPhone: brokerages.brokerPhone,
    })
    .from(brokerages)
    .where(eq(brokerages.id, brokerageId))
    .limit(1);
  const r = rows[0];
  if (!r) return null;
  return {
    brokerageId: r.brokerageId,
    notificationChannel: (r.notificationChannel ?? "whatsapp") as NotificationChannel,
    slackLeadsChannelId: r.slackLeadsChannelId,
    slackAdminChannelId: r.slackAdminChannelId,
    brokerPhone: r.brokerPhone,
  };
}

// ============================================================================
// A. Agent-facing viewing-confirm DM (the interactive one)
// ============================================================================

export interface AgentViewingRequestArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  agent: {
    id: string;
    name: string;
    phone: string;
    slackUserId: string | null;
  };
  viewing: {
    id: string;
    scheduledAt: Date;
  };
  listing: {
    title: string;
    area: string;
    priceAed: number;
    transaction: "sale" | "rent";
  };
  lead: {
    name: string | null;
    phone: string;
  };
  timezone: string;
}

export interface AgentViewingRequestResult {
  delivered: Array<{ channel: "slack" | "whatsapp"; ref: string }>;
  skipped: Array<{ channel: "slack" | "whatsapp"; reason: string }>;
}

export async function notifyAgentViewingRequest(
  args: AgentViewingRequestArgs,
): Promise<AgentViewingRequestResult> {
  const result: AgentViewingRequestResult = { delivered: [], skipped: [] };
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.agent.slackUserId) {
      result.skipped.push({ channel: "slack", reason: "agent has no slack_user_id" });
    } else {
      const sent = await sendViewingConfirmationDm({
        agentSlackUserId: args.agent.slackUserId,
        viewingId: args.viewing.id,
        leadName: args.lead.name,
        leadPhone: args.lead.phone,
        listingTitle: args.listing.title,
        listingArea: args.listing.area,
        listingPriceAed: args.listing.priceAed,
        listingTransaction: args.listing.transaction,
        scheduledAt: args.viewing.scheduledAt,
        timezone: args.timezone,
        log: args.log,
      });
      result.delivered.push({ channel: "slack", ref: `${sent.channel}/${sent.ts}` });
    }
  }

  if (want("whatsapp")) {
    // TODO Day 4: send Twilio Content template `agent_viewing_confirm` with
    // 4 quick-reply buttons (Confirm / Suggest new time / Reject / Reassign)
    // to args.agent.phone via sendWhatsAppTwoPhase. ButtonPayloads carry the
    // viewing_id so apps/worker/src/agent/agent-actions.ts can resolve.
    await auditNotificationGap(args.db, args.routing, {
      kind: "agent_viewing_request",
      reason: "wa_branch_not_yet_wired_day4",
      viewingId: args.viewing.id,
      agentId: args.agent.id,
    });
    result.skipped.push({ channel: "whatsapp", reason: "wa_branch_not_yet_wired_day4" });
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "agent_viewing_request",
      reason: "channel_none",
      viewingId: args.viewing.id,
      agentId: args.agent.id,
    });
    result.skipped.push({ channel: "slack", reason: "channel_none" });
  }

  return result;
}

// ============================================================================
// B. Lead escalation alert (rich card with reason + profile + recent turns)
// ============================================================================

export interface LeadEscalationArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  reason: string;
  text: string;
  blocks: unknown[];
}

export async function notifyLeadEscalation(args: LeadEscalationArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.routing.slackLeadsChannelId) {
      args.log?.warn("lead_escalation skipped: no slack_leads_channel_id", {
        brokerage_id: args.routing.brokerageId,
      });
    } else {
      try {
        await postToChannel({
          channelId: args.routing.slackLeadsChannelId,
          text: args.text,
          blocks: args.blocks,
          log: args.log,
        });
      } catch (err) {
        args.log?.warn("lead_escalation slack post failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (want("whatsapp")) {
    // TODO Day 4: send Twilio Content template `lead_escalation_alert` with
    // condensed text version of args.text + dashboard link to args.routing.brokerPhone.
    await auditNotificationGap(args.db, args.routing, {
      kind: "lead_escalation",
      reason: "wa_branch_not_yet_wired_day4",
      escalationReason: args.reason,
    });
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "lead_escalation",
      reason: "channel_none",
      escalationReason: args.reason,
    });
  }
}

// ============================================================================
// C. PII deletion approval (admin-only, with Approve/Hold buttons)
// ============================================================================

export interface PiiDeletionRequestArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  text: string;
  blocks: unknown[];
}

export async function notifyPiiDeletionRequest(args: PiiDeletionRequestArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.routing.slackAdminChannelId) {
      args.log?.warn("pii_deletion skipped: no slack_admin_channel_id", {
        brokerage_id: args.routing.brokerageId,
      });
    } else {
      try {
        await postToChannel({
          channelId: args.routing.slackAdminChannelId,
          text: args.text,
          blocks: args.blocks,
          log: args.log,
        });
      } catch (err) {
        args.log?.warn("pii_deletion slack post failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (want("whatsapp")) {
    // TODO Day 4: send Twilio Content template `pii_deletion_approval` with
    // Approve/Hold quick-reply buttons to args.routing.brokerPhone (which is
    // the admin's phone).
    await auditNotificationGap(args.db, args.routing, {
      kind: "pii_deletion_request",
      reason: "wa_branch_not_yet_wired_day4",
    });
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "pii_deletion_request",
      reason: "channel_none",
    });
  }
}

// ============================================================================
// D. Operational broker alert (text only — cost spike, AI paused, viewing
//    timeout, daily report)
// ============================================================================

export interface OperationalAlertArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  // Which channel to target. 'admin' = slack_admin_channel_id, 'leads' =
  // slack_leads_channel_id. WA branch always targets brokerPhone.
  destination: "admin" | "leads";
  text: string;
  blocks?: unknown[];
}

export async function notifyOperationalAlert(args: OperationalAlertArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    const channelId =
      args.destination === "admin"
        ? args.routing.slackAdminChannelId
        : args.routing.slackLeadsChannelId;
    if (!channelId) {
      args.log?.warn("operational_alert skipped: no slack channel configured", {
        brokerage_id: args.routing.brokerageId,
        destination: args.destination,
      });
    } else {
      try {
        await postToChannel({ channelId, text: args.text, blocks: args.blocks, log: args.log });
      } catch (err) {
        args.log?.warn("operational_alert slack post failed", {
          err: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  if (want("whatsapp")) {
    // TODO Day 4: send Twilio Content template `broker_admin_alert` with
    // args.text body to args.routing.brokerPhone.
    await auditNotificationGap(args.db, args.routing, {
      kind: "operational_alert",
      reason: "wa_branch_not_yet_wired_day4",
      destination: args.destination,
    });
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "operational_alert",
      reason: "channel_none",
      destination: args.destination,
    });
  }
}

// ============================================================================
// E. Agent-facing cancellation alert (lead cancelled the viewing — text only,
//    no buttons; agent just needs to know)
// ============================================================================

export interface AgentViewingCancelledArgs {
  db: Database;
  log?: Logger;
  routing: BrokerageRouting;
  agent: {
    id: string;
    phone: string;
    slackUserId: string | null;
  };
  text: string;
}

export async function notifyAgentViewingCancelled(args: AgentViewingCancelledArgs): Promise<void> {
  const want = (ch: "slack" | "whatsapp") =>
    args.routing.notificationChannel === ch || args.routing.notificationChannel === "both";

  if (want("slack")) {
    if (!args.agent.slackUserId) {
      args.log?.warn("agent_viewing_cancelled skipped: agent has no slack_user_id", {
        agent_id: args.agent.id,
      });
    } else {
      try {
        await postToChannel({
          channelId: args.agent.slackUserId,
          text: args.text,
          log: args.log,
        });
      } catch {
        // ignore — cancellation is already persisted
      }
    }
  }

  if (want("whatsapp")) {
    // TODO Day 4: send WA freeform text to args.agent.phone (no template
    // needed — agents have an open 24h session window via prior interactions).
    await auditNotificationGap(args.db, args.routing, {
      kind: "agent_viewing_cancelled",
      reason: "wa_branch_not_yet_wired_day4",
      agentId: args.agent.id,
    });
  }

  if (args.routing.notificationChannel === "none") {
    await auditNotificationGap(args.db, args.routing, {
      kind: "agent_viewing_cancelled",
      reason: "channel_none",
      agentId: args.agent.id,
    });
  }
}

// ============================================================================
// Internal: audit-log a notification that was suppressed or routed to a
// not-yet-wired channel. Lets us debug "why didn't broker X get the alert?"
// without having to grep the logs.
// ============================================================================

async function auditNotificationGap(
  db: Database,
  routing: BrokerageRouting,
  metadata: Record<string, unknown>,
): Promise<void> {
  try {
    await db.insert(auditLog).values({
      brokerageId: routing.brokerageId,
      eventType: "broker_setting_change",
      actor: "system:notifications",
      metadata: {
        gap: true,
        notification_channel: routing.notificationChannel,
        ...metadata,
      },
    });
  } catch {
    // audit-log failure must not break the notification path
  }
  // Tell the type system we read sql so the import isn't dead.
  void sql;
}
