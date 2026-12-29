/**
 * Decides whether a message asks us to stop messaging.
 *
 * An opt-out word inside a longer sentence is not enough: "Can I cancel the
 * 12 pm viewing?" and "Is there a bus stop nearby?" are normal questions.
 * So a message counts only when it is nothing but an opt-out word, or when it
 * contains a phrase that is clearly about the messages themselves.
 *
 * JavaScript's \b only knows ASCII letters, so it never matches around Arabic
 * or Hindi words. The text is split into Unicode words instead.
 */

const STOP_WORDS = new Set(["stop", "stopall", "unsubscribe", "توقف", "توقفوا", "रोको", "बंद"]);

// Polite or filler words that may surround a stop word: "ok, stop it please".
const FILLER_WORDS = new Set([
  ...["please", "pls", "ok", "okay", "no", "just", "now", "it", "this", "thanks"],
  ...["من", "فضلك", "لطفا"],
  ...["कृपया", "प्लीज", "करो", "करें", "कर", "दो", "इसे"],
]);

// "Cancel" may be about a viewing, so it counts only as the entire message.
const ONLY_IF_ALONE = new Set(["cancel", "إلغاء"]);

const OPT_OUT_PHRASES = [
  /(?:^| )unsubscribe(?: |$)/,
  /(?:^| )opt(?:ing)? ?out(?: |$)/,
  /(?:^| )stop (?:messaging|texting|contacting|spamming|bothering)(?: |$)/,
  /(?:^| )stop (?:sending )?(?:me )?(?:any |these |the |your |more )*(?:messages|texts|updates)(?: |$)/,
  /(?:^| )(?:dont|do not|never) (?:message|text|contact) me(?: (?:again|anymore|any more|please))*$/,
  /(?:^| )(?:remove|delete) (?:me|my number) from (?:your|the|this) list(?: |$)/,
  /(?:^| )(?:إلغاء|الغاء) الاشتراك(?: |$)/,
  /(?:^| )لا (?:تراسلني|تراسلوني)(?: |$)/,
  /(?:^| )(?:मैसेज|मेसेज|संदेश) (?:मत (?:करो|भेजो|भेजें)|बंद (?:करो|करें))(?: |$)/,
];

function toWords(text: string): string[] {
  return (
    text
      .normalize("NFC")
      .toLowerCase()
      .replace(/['’]/g, "")
      .match(/[\p{L}\p{M}\p{N}]+/gu) ?? []
  );
}

export function isOptOut(text: string): boolean {
  const words = toWords(text);
  if (words.length === 0) return false;

  const [first] = words;
  if (words.length === 1 && first !== undefined && ONLY_IF_ALONE.has(first)) return true;

  const onlyStopAndFiller = words.every((w) => STOP_WORDS.has(w) || FILLER_WORDS.has(w));
  if (onlyStopAndFiller && words.some((w) => STOP_WORDS.has(w))) return true;

  const sentence = words.join(" ");
  return OPT_OUT_PHRASES.some((phrase) => phrase.test(sentence));
}
