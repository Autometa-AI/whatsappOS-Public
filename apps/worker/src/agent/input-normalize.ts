import { type Database, leads, sql } from "@whatsappos/db";
import type { Language, Logger } from "@whatsappos/shared";
import { detectLanguage } from "./classifiers";

/**
 * Stage 2: language detection only. Voice (Whisper) and image (Sonnet vision)
 * inputs land in stage 5; here we just check whether the inbound has media
 * URLs and surface that as a flag the run.ts orchestrator can read.
 *
 * Multi-message debounce is also a stub here — the 8s window is added in
 * stage 5. For stage 2 every inbound triggers exactly one agent run.
 */
export interface NormalizeInboundArgs {
  inboundBody: string;
  mediaUrls: string[] | null;
  mediaTypes: string[] | null;
  /** The lead's prior preferred_language, if known. */
  currentLanguage: Language;
  log?: Logger;
}

export interface NormalizeInboundResult {
  /** The text the agent should treat as the lead's most recent message. */
  effectiveBody: string;
  detectedLanguage: Language;
  languageConfidence: number;
  hasVoiceNote: boolean;
  hasImage: boolean;
  /** True when stage-5 transcription/vision is needed but not yet available. */
  needsDeferredHandling: boolean;
}

export async function normalizeInbound(
  args: NormalizeInboundArgs,
): Promise<NormalizeInboundResult> {
  const types = args.mediaTypes ?? [];
  const hasVoiceNote = types.some((t) => t.startsWith("audio/"));
  const hasImage = types.some((t) => t.startsWith("image/"));

  // Stage 2 has no whisper/vision yet, so non-text inputs short-circuit.
  if (hasVoiceNote || hasImage) {
    return {
      effectiveBody: args.inboundBody,
      detectedLanguage: args.currentLanguage,
      languageConfidence: 0,
      hasVoiceNote,
      hasImage,
      needsDeferredHandling: true,
    };
  }

  if (!args.inboundBody.trim()) {
    return {
      effectiveBody: args.inboundBody,
      detectedLanguage: args.currentLanguage,
      languageConfidence: 0,
      hasVoiceNote: false,
      hasImage: false,
      needsDeferredHandling: false,
    };
  }

  const { language, confidence } = await detectLanguage(args.inboundBody, { log: args.log });
  // "other" stays as-is at the agent context level (we fall back to English in
  // the system prompt) but is reported here for telemetry.
  const finalLang: Language = language === "other" ? args.currentLanguage : language;
  return {
    effectiveBody: args.inboundBody,
    detectedLanguage: finalLang,
    languageConfidence: confidence,
    hasVoiceNote: false,
    hasImage: false,
    needsDeferredHandling: false,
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
