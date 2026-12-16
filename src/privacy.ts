/**
 * What may leave the vault (spec D12). Pure functions: no Obsidian API, so the
 * rules are testable and the same on every device.
 *
 * The secret patterns are copied from mindgraph-mcp (src/import-notes.ts
 * IMPORT_SECRET_PATTERNS and src/hook-memory.ts SECRET_PATTERNS, origin/main
 * 2026-12-16). They catch key-shaped strings, not every secret: a backstop,
 * not a guarantee (README says so).
 */

const SECRET_PATTERNS: RegExp[] = [
  // hook-memory.ts SECRET_PATTERNS
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b(?:mg|sk|pk|rk)[_-](?:live[_-]|test[_-]|ant[_-]|proj[_-])?[A-Za-z0-9_-]{16,}/,
  /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{20,})/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/i,
  /\b((?:api[_-]?key|secret|token|password|passwd|access[_-]?key|client[_-]?secret)\b["']?\s*[:=]\s*)["']?[^\s"',;]{8,}["']?/i,
  // import-notes.ts IMPORT_SECRET_PATTERNS
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY/,
  /[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)["']?\s*[:=]\s*["']?[^\s"',;]{8,}/i,
  /[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s@/]+@/i,
  /(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{16,}/,
  /AIza[0-9A-Za-z_-]{35}/,
  /npm_[A-Za-z0-9]{36}/,
  /glpat-[A-Za-z0-9_-]{20,}/,
  /FlyV1 /,
];

/** Whether `text` looks like it holds a password, key or token. */
export function looksLikeSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** Top-level frontmatter keys (and one nested level), lower-cased. A block
 * without its closing `---` counts as none. Same rules as mindgraph-mcp. */
export function parseFrontmatter(text: string): Record<string, string> {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return {};
  const out: Record<string, string> = {};
  let parent: string | undefined;
  for (let i = 1; i < lines.length && i < 200; i++) {
    const line = lines[i];
    if (line.trim() === "---" || line.trim() === "...") return out;
    const match = /^(\s*)([A-Za-z0-9_.-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const [, indent, key, raw] = match;
    const value = raw.trim().replace(/^(["'])(.*)\1$/, "$2");
    if (indent.length === 0) {
      parent = value === "" ? key.toLowerCase() : undefined;
      out[key.toLowerCase()] = value;
    } else if (parent) {
      out[`${parent}.${key.toLowerCase()}`] = value;
    }
  }
  return {};
}

/** The note body without its frontmatter block (spec D5, D6). */
export function stripFrontmatter(text: string): string {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== "---") return text;
  for (let i = 1; i < lines.length && i < 200; i++) {
    if (lines[i].trim() === "---" || lines[i].trim() === "...") {
      return lines.slice(i + 1).join("\n").replace(/^\s*\n/, "");
    }
  }
  return text;
}

/** Whole-segment folder match: "Projects/Acme" holds "Projects/Acme/x.md",
 * never "Projects/Acme-Private/x.md". `caseInsensitive` follows the platform. */
export function inFolder(path: string, folder: string, caseInsensitive: boolean): boolean {
  const norm = (s: string) => {
    const trimmed = s.replace(/^\/+|\/+$/g, "");
    return caseInsensitive ? trimmed.toLowerCase() : trimmed;
  };
  const f = norm(folder);
  const p = norm(path);
  if (f === "") return true;
  return p === f || p.startsWith(`${f}/`);
}

export type Level = "full" | "search";

export interface SharedFolder {
  path: string;
  level: Level;
  /** Notes | Meeting notes | Journal (spec D6). */
  kind?: "notes" | "meeting_notes" | "journal";
}

export type Ineligible =
  | "not_markdown"
  | "excluded_folder"
  | "not_shared"
  | "private"
  | "secret";

export interface NoteFacts {
  path: string;
  /** The note's name without extension. */
  title: string;
  /** Full file text, frontmatter included. */
  text: string;
}

export interface EligibilityRules {
  folders: SharedFolder[];
  /** Never shared, whatever the folders say: the config folder, the articles folder. */
  excluded: string[];
  caseInsensitive: boolean;
}

/** The deepest shared folder holding `path`, or undefined. */
export function sharedFolderFor(path: string, rules: EligibilityRules): SharedFolder | undefined {
  let best: SharedFolder | undefined;
  for (const folder of rules.folders) {
    if (inFolder(path, folder.path, rules.caseInsensitive)) {
      if (!best || folder.path.length > best.path.length) best = folder;
    }
  }
  return best;
}

/**
 * The part of eligibility that depends only on the path and the rules, so a
 * caller can rule a note out without reading it.
 */
export function placement(
  path: string,
  rules: EligibilityRules,
): { ok: true; folder: SharedFolder } | { ok: false; reason: "not_markdown" | "excluded_folder" | "not_shared" } {
  if (!path.toLowerCase().endsWith(".md")) return { ok: false, reason: "not_markdown" };
  if (rules.excluded.some((folder) => inFolder(path, folder, rules.caseInsensitive))) {
    return { ok: false, reason: "excluded_folder" };
  }
  const folder = sharedFolderFor(path, rules);
  if (!folder) return { ok: false, reason: "not_shared" };
  return { ok: true, folder };
}

/**
 * Whether a note may be sent, or looked up, at all (invariant 1). The panel
 * uses the same answer: an ineligible note makes no request.
 */
export function eligibility(
  note: NoteFacts,
  rules: EligibilityRules,
): { ok: true; folder: SharedFolder } | { ok: false; reason: Ineligible } {
  const placed = placement(note.path, rules);
  if (!placed.ok) return placed;
  const folder = placed.folder;
  const front = parseFrontmatter(note.text);
  const flag = (front["mindgraph"] ?? "").toLowerCase();
  if (flag === "private" || flag === "skip") return { ok: false, reason: "private" };
  if (looksLikeSecret(note.path) || looksLikeSecret(note.title) || looksLikeSecret(note.text)) {
    return { ok: false, reason: "secret" };
  }
  return { ok: true, folder };
}
