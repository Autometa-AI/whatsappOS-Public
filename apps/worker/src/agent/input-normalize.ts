import { type Database, costTracking, leads, messages, sql } from "@whatsappos/db";
import type { AgentContext, Language, Logger } from "@whatsappos/shared";
import { describeImage } from "../lib/vision";
import { transcribeAudio } from "../lib/whisper";
import { detectLanguage } from "./classifiers";

/**
 * Stage 5: language detection + Whisper transcription + Sonnet vision.
 * Replaces the Stage-2 stub. Voice notes get transcribed and the message
 * body becomes the transcript so STOP regex etc. operate on real text.
 * Images get described and (optionally) matched against listings; the
 * description is injected as additional context. Vision output CANNOT
 * ground prices — that guard lives in post-checks.
 */
export interface NormalizeInboundArgs {
  inboundMessageId: string;
  inboundBody: string;
  mediaUrls: string[] | null;
  mediaTypes: string[] | null;
  /** The lead's prior preferred_language, if known. */
  currentLanguage: Language;
  /** Listings snapshot — used by image vision to identify matches. */
  listingsSnapshot: AgentContext["listingsSnapshot"];
  brokerageId: string;
  conversationId: string;
  db: Database;
  log?: Logger;
}

export interface NormalizeInboundResult {
  effectiveBody: string;
  detectedLanguage: Language;
  languageConfidence: number;
  hasVoiceNote: boolean;
  hasImage: boolean;
  voiceTranscript: string | null;
  imageDescription: string | null;
  matchedListingId: string | null;
  /** True when Whisper or vision failed and we should escalate. */
  failed: boolean;
}

export async function normalizeInbound(
  args: NormalizeInboundArgs,
): Promise<NormalizeInboundResult> {
  const types = args.mediaTypes ?? [];
  const urls = args.mediaUrls ?? [];
  const audioIdx = types.findIndex((t) => t.startsWith("audio/"));
  const imageIdx = types.findIndex((t) => t.startsWith("image/"));

  let effectiveBody = args.inboundBody;
  let voiceTranscript: string | null = null;
  let imageDescription: string | null = null;
  let matchedListingId: string | null = null;
  let failed = false;

  // Voice note — transcribe via Whisper, replace body with transcript.
  if (audioIdx >= 0 && urls[audioIdx]) {
    try {
      const result = await transcribeAudio({
        twilioMediaUrl: urls[audioIdx],
        languageHint: args.currentLanguage,
        log: args.log,
      });
      voiceTranscript = result.text;
      effectiveBody = result.text || args.inboundBody || "(empty voice note)";
      args.log?.info("whisper transcribed", {
        message_id: args.inboundMessageId,
        chars: result.text.length,
        seconds: result.durationSeconds,
        language: result.language,
      });

      // Track Whisper cost.
      const whisperUsd = (result.durationSeconds / 60) * 0.006;
      const now = new Date();
      await args.db.insert(costTracking).values({
        brokerageId: args.brokerageId,
        conversationId: args.conversationId,
        date: now.toISOString().slice(0, 10),
        hour: now.getUTCHours(),
        whisperMinutes: (result.durationSeconds / 60).toFixed(2),
        whisperEstimatedUsd: whisperUsd.toFixed(4),
        totalEstimatedUsd: whisperUsd.toFixed(4),
      });
    } catch (err) {
      // If the lead included a text caption alongside the voice note, use it
      // instead of escalating — the caption usually carries the intent ("yes
      // book the viewing"). Only escalate when there's nothing else to work with.
      const haveCaption = (args.inboundBody ?? "").trim().length > 0;
      args.log?.error("whisper failed", {
        message_id: args.inboundMessageId,
        err: err instanceof Error ? err.message : String(err),
        falling_back_to_caption: haveCaption,
      });
      if (haveCaption) {
        // Use the caption as effectiveBody; do NOT set failed=true.
        // voiceTranscript stays null so we don't persist a wrong transcript.
        effectiveBody = args.inboundBody;
      } else {
        failed = true;
      }
    }
  }

  // Image — describe via Sonnet vision, optionally match a listing.
  if (imageIdx >= 0 && urls[imageIdx]) {
    try {
      const result = await describeImage({
        twilioMediaUrl: urls[imageIdx],
        caption: args.inboundBody,
        listingsHint: args.listingsSnapshot.map((l) => ({
          id: l.id,
          title: l.title,
          area: l.area,
          building: null,
        })),
        log: args.log,
      });
      imageDescription = result.description;
      matchedListingId = result.matchedListingId;
      // Don't replace body — image caption stays as-is and the description
      // is appended to the agent's view via system note in run.ts.
      args.log?.info("vision described", {
        message_id: args.inboundMessageId,
        matched_listing_id: matchedListingId,
        chars: result.description.length,
      });
    } catch (err) {
      args.log?.error("vision failed; will escalate", {
        message_id: args.inboundMessageId,
        err: err instanceof Error ? err.message : String(err),
      });
      failed = true;
    }
  }

  // Persist transcript + description back to the message row.
  if (voiceTranscript || imageDescription) {
    await args.db
      .update(messages)
      .set({
        body: effectiveBody,
        voiceTranscript: voiceTranscript ?? undefined,
        imageDescription: imageDescription ?? undefined,
      })
      .where(sql`${messages.id} = ${args.inboundMessageId}`);
  }

  // Language detection runs against the (possibly-transcribed) text.
  let detectedLanguage: Language = args.currentLanguage;
  let languageConfidence = 0;
  if (effectiveBody.trim()) {
    const detected = await detectLanguage(effectiveBody, { log: args.log });
    languageConfidence = detected.confidence;
    if (detected.language !== "other") {
      detectedLanguage = detected.language;
    }
  }

  return {
    effectiveBody,
    detectedLanguage,
    languageConfidence,
    hasVoiceNote: audioIdx >= 0,
    hasImage: imageIdx >= 0,
    voiceTranscript,
    imageDescription,
    matchedListingId,
    failed,
  };
}

/** Persist the detected language back to the lead row (only if confident). */
export async function persistDetectedLanguage(
  db: Database,
  leadId: string,
  language: Language,
  confidence: number,
): Promise<void> {
  if (confidence < 0.85) return;
  await db.update(leads).set({ preferredLanguage: language }).where(sql`${leads.id} = ${leadId}`);
}
