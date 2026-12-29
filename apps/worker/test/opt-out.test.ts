import { describe, expect, it } from "vitest";
import { isOptOut } from "../src/agent/opt-out";

describe("isOptOut", () => {
  it.each([
    "stop",
    "STOP",
    "Stop.",
    "Ok, stop it please",
    "Stop messaging", // our own menu button
    "Please stop messaging me",
    "stop sending me messages",
    "Unsubscribe",
    "please unsubscribe me",
    "opt out",
    "I want to opt-out",
    "cancel",
    "Don't message me again",
    "Don’t contact me",
    "Remove me from your list",
  ])("opts out in English: %s", (text) => {
    expect(isOptOut(text)).toBe(true);
  });

  it.each(["توقف", "توقف من فضلك", "إلغاء", "إلغاء الاشتراك", "لا تراسلني"])(
    "opts out in Arabic: %s",
    (text) => {
      expect(isOptOut(text)).toBe(true);
    },
  );

  it.each(["बंद", "बंद करो", "रोको", "कृपया रोको", "मैसेज मत करो"])("opts out in Hindi: %s", (text) => {
    expect(isOptOut(text)).toBe(true);
  });

  it.each([
    "Can I cancel the 12 pm viewing?",
    "No, cancel that one",
    "Is there a bus stop nearby?",
    "Does the metro stop near Marina Gate 2?",
    "Don't call me, message me here instead",
    "Don't message me before 5 pm",
    "Stop showing me studios, I want a 2 bedroom",
    "ok",
    "",
    "أريد إلغاء موعد المعاينة",
    "क्या बालकनी बंद है?",
  ])("keeps talking to the lead: %s", (text) => {
    expect(isOptOut(text)).toBe(false);
  });
});
