// Its own file, with no imports: the Zuppler mapper uses it, and order-revisions.ts leads back to the mapper.

/**
 * Takes anything that looks like contact data out of free text: email
 * addresses, and any run of 7+ digits (spaces, dots, dashes and brackets
 * allowed between them) - a phone number, or worse. Keeps short numbers
 * ("2x", "$4.50", "#12").
 */
export function scrubPii(s: string): string {
  return s
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[removed]")
    .replace(/\(?(?:\+?\d[\s().-]*){7,}/g, (m) => (m.replace(/\D/g, "").length >= 7 ? "[removed] " : m))
    .replace(/\s+/g, " ")
    .trim();
}
