/**
 * Phone numbers and email addresses in a piece of text.
 *
 * One definition for every place that has to keep a person's contact details
 * out of something shared: a published skill (`skills/privacy.ts`) and a
 * subject lesson (`persona/domains.ts`).
 */

/** Digits that could be a phone number, in the shapes people actually type. */
const PHONE_RE = /(?:\+?1[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/gi;

/** Every phone-shaped run of digits, as written. */
export function phoneShapesIn(text: string): string[] {
  return [...text.matchAll(PHONE_RE)].map((m) => m[0]);
}

/**
 * Phone numbers: ten or eleven digits in a phone's shape, and not the tail of
 * a longer number. A date, a clock time, an IP address, a version and a
 * thirteen-digit timestamp are none of them.
 */
export function phoneNumbersIn(text: string): string[] {
  return [...text.matchAll(PHONE_RE)]
    .filter((m) => isPhoneNumber(text, m[0], m.index ?? 0))
    .map((m) => m[0]);
}

function isPhoneNumber(text: string, found: string, at: number): boolean {
  const digits = found.replace(/\D/g, "");
  if (digits.length !== 10 && digits.length !== 11) return false;
  return !(at > 0 && /\d/.test(text[at - 1]!));
}

export function emailAddressesIn(text: string): string[] {
  return [...text.matchAll(EMAIL_RE)].map((m) => m[0]);
}

/** The text with every phone number and email address taken out. */
export function withoutContactDetails(text: string): string {
  const noEmail = text.replace(EMAIL_RE, "[address left out]");
  return noEmail.replace(PHONE_RE, (found: string, at: number) =>
    isPhoneNumber(noEmail, found, at) ? "[number left out]" : found,
  );
}
