/**
 * Search only (spec D5): a note body is split into sections of at most
 * `maxBytes` UTF-8 bytes, at headings, then paragraphs, then sentence ends,
 * then words. Never mid-word unless a single word exceeds the limit.
 */

const encoder = new TextEncoder();

export const REMEMBER_MAX_BYTES = 8 * 1024;

export function utf8Length(text: string): number {
  return encoder.encode(text).length;
}

export interface Section {
  text: string;
  /** The heading this section starts under, when it starts at one. */
  heading?: string;
}

function splitKeeping(text: string, pattern: RegExp): string[] {
  const parts: string[] = [];
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const end = (match.index ?? 0) + match[0].length;
    parts.push(text.slice(last, end));
    last = end;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts.filter((p) => p.length > 0);
}

/** Pack units greedily into chunks no larger than `max` bytes. */
function pack(units: string[], max: number, finer: (unit: string) => string[]): string[] {
  const out: string[] = [];
  let current = "";
  for (const unit of units) {
    if (utf8Length(unit) > max) {
      if (current) {
        out.push(current);
        current = "";
      }
      out.push(...pack(finer(unit), max, finer === words ? hardSplit : words));
      continue;
    }
    if (utf8Length(current + unit) > max) {
      out.push(current);
      current = unit;
    } else {
      current += unit;
    }
  }
  if (current) out.push(current);
  return out;
}

function sentences(text: string): string[] {
  return splitKeeping(text, /[.!?…]["')\]]*\s+/g);
}

function words(text: string): string[] {
  return splitKeeping(text, /\s+/g);
}

function hardSplit(text: string): string[] {
  // A single word longer than the limit: split on code points.
  return Array.from(text);
}

function paragraphs(text: string): string[] {
  return splitKeeping(text, /\n\s*\n/g);
}

export function splitIntoSections(body: string, maxBytes = REMEMBER_MAX_BYTES): Section[] {
  const text = body.replace(/\r\n/g, "\n");
  if (text.trim() === "") return [];
  // Split before every Markdown heading line.
  const blocks: string[] = [];
  let last = 0;
  for (const match of text.matchAll(/^#{1,6} .*$/gm)) {
    const at = match.index ?? 0;
    if (at > last) blocks.push(text.slice(last, at));
    last = at;
  }
  blocks.push(text.slice(last));

  const sections: Section[] = [];
  for (const block of blocks) {
    if (block.trim() === "") continue;
    const headingMatch = /^(#{1,6}) (.*)$/m.exec(block);
    const heading = headingMatch && block.startsWith(headingMatch[0]) ? headingMatch[2].trim() : undefined;
    const pieces =
      utf8Length(block) <= maxBytes
        ? [block]
        : pack(paragraphs(block), maxBytes, (p) => (sentences(p).length > 1 ? sentences(p) : words(p)));
    pieces.forEach((piece, i) => {
      const trimmed = piece.trim();
      if (trimmed) sections.push({ text: trimmed, heading: i === 0 ? heading : undefined });
    });
  }
  // Merge consecutive small sections so a note with many short headings does
  // not become many tiny items.
  const merged: Section[] = [];
  for (const section of sections) {
    const prev = merged[merged.length - 1];
    if (prev && utf8Length(`${prev.text}\n\n${section.text}`) <= maxBytes) {
      prev.text = `${prev.text}\n\n${section.text}`;
    } else {
      merged.push({ ...section });
    }
  }
  return merged;
}
