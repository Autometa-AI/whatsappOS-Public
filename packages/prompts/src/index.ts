import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const SYSTEM_PROMPT_EN = readFileSync(join(here, "system-en.md"), "utf-8");

/**
 * Stage 2 ships English only. Arabic and Hindi prompts (system-ar.md,
 * system-hi.md) are placeholders for now and resolve to the English copy
 * until Sai supplies the localized versions in stage 5.
 */
export const SYSTEM_PROMPTS: Record<"en" | "ar" | "hi", string> = {
  en: SYSTEM_PROMPT_EN,
  ar: SYSTEM_PROMPT_EN,
  hi: SYSTEM_PROMPT_EN,
};
