/**
 * Orders that go to the kitchen but are not sales.
 *
 * "test" is a CRM-issued test order: nobody cooks it. "remake" (migration 084,
 * CRM Ticket #5145, Nick 2026-12-27) is food the restaurant makes again for
 * free: it must be listed, printed and alerted on like any order, and must
 * never reach a payout, a sales total, a customer's order count, the score or
 * the restaurant's POS.
 */
export const isRemakeOrder = (o: { source?: string | null }): boolean => o.source === "remake";

/** False for the sources above. */
export const countsAsSale = (o: { source?: string | null }): boolean => o.source !== "test" && o.source !== "remake";

/** What the ticket, the tablet and the order feed say about the money on a remake. Matches ticket.ts TENDER_LINE_RE. */
export const REMAKE_TENDER_LINE = "REMAKE - DO NOT COLLECT";
