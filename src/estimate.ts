/**
 * The one estimator every cost line comes from (spec D13), never hand-written
 * copy. Cloud reads a Full note for 2 credits a page, a page being 3,000
 * bytes of the request, at least one page a note; Search only is free.
 */

import type { DocumentInput } from "./sync";

export const CREDITS_PER_PAGE = 2;
export const PAGE_BYTES = 3000;

const bytes = (text: string): number => new TextEncoder().encode(text).length;

/** The request Cloud bills, as the sync sends it. */
export function requestBytes(input: DocumentInput): number {
  return bytes(JSON.stringify(input));
}

/** Credits to read these notes once with Full on Cloud. */
export function cloudFullCredits(requests: number[]): number {
  return requests.reduce((sum, size) => sum + CREDITS_PER_PAGE * Math.max(1, Math.ceil(size / PAGE_BYTES)), 0);
}

/** "about" means two significant figures: 9,184 → 9,200; 38 → 38. */
export function about(n: number): string {
  if (n < 100) return n.toLocaleString("en-US");
  const step = 10 ** (Math.floor(Math.log10(n)) - 1);
  return (Math.round(n / step) * step).toLocaleString("en-US");
}

/** The S3 cost line for a level at a destination, or null where none applies. */
export function costLine(destination: "cloud" | "server", level: "full" | "search", credits: number): string | null {
  if (destination !== "cloud") return null;
  if (level === "search") return "Free.";
  return `Uses about ${about(credits)} credits once; edits use more.`;
}
