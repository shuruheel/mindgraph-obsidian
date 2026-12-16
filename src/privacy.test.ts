import { describe, expect, test } from "vitest";
import { eligibility, inFolder, looksLikeSecret, parseFrontmatter, stripFrontmatter, type EligibilityRules } from "./privacy";

const rules: EligibilityRules = {
  folders: [
    { path: "Projects/Acme", level: "full" },
    { path: "Reading", level: "search" },
  ],
  excluded: [".obsidian", "MindGraph"],
  caseInsensitive: false,
};

const note = (path: string, text = "Plain note.") => ({
  path,
  title: path.split("/").pop()!.replace(/\.md$/, ""),
  text,
});

describe("folder matching", () => {
  test("whole path segments only", () => {
    expect(inFolder("Projects/Acme/call.md", "Projects/Acme", false)).toBe(true);
    expect(inFolder("Projects/Acme-Private/call.md", "Projects/Acme", false)).toBe(false);
    expect(inFolder("Projects/Acme", "Projects/Acme/", false)).toBe(true);
  });
  test("case follows the platform", () => {
    expect(inFolder("projects/acme/call.md", "Projects/Acme", false)).toBe(false);
    expect(inFolder("projects/acme/call.md", "Projects/Acme", true)).toBe(true);
  });
});

describe("eligibility", () => {
  test("a note in a shared folder is eligible, with the deepest folder", () => {
    const r = eligibility(note("Projects/Acme/call.md"), {
      ...rules,
      folders: [...rules.folders, { path: "Projects", level: "search" }],
    });
    expect(r).toEqual({ ok: true, folder: { path: "Projects/Acme", level: "full" } });
  });
  test("outside shared folders", () => {
    expect(eligibility(note("Journal/today.md"), rules)).toEqual({ ok: false, reason: "not_shared" });
  });
  test("excluded folders win over sharing", () => {
    const r = eligibility(note("MindGraph/article.md"), { ...rules, folders: [{ path: "", level: "full" }] });
    expect(r).toEqual({ ok: false, reason: "excluded_folder" });
  });
  test("private and skip properties", () => {
    for (const flag of ["private", "skip", "Private"]) {
      const r = eligibility(note("Reading/x.md", `---\nmindgraph: ${flag}\n---\nBody`), rules);
      expect(r).toEqual({ ok: false, reason: "private" });
    }
  });
  test("secrets in the body, frontmatter, title or path", () => {
    const aws = "AKIAABCDEFGHIJKLMNOP";
    expect(eligibility(note("Reading/x.md", `key ${aws}`), rules)).toEqual({ ok: false, reason: "secret" });
    expect(eligibility(note("Reading/x.md", `---\ntoken: abcdefghijkl1234\n---\nBody`), rules)).toEqual({
      ok: false,
      reason: "secret",
    });
    expect(eligibility(note(`Reading/${aws}.md`), rules)).toEqual({ ok: false, reason: "secret" });
  });
  test("non-Markdown files", () => {
    expect(eligibility(note("Reading/scan.pdf"), rules)).toEqual({ ok: false, reason: "not_markdown" });
  });
});

describe("secret shapes", () => {
  test.each([
    "-----BEGIN RSA PRIVATE KEY-----",
    "postgres://user:hunter22@db.example.com/x",
    "sk_live_0123456789abcdefABCD",
    "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    "password = correcthorse",
    "AIzaSyA-0123456789abcdefghijklmnopqrstuv",
  ])("%s", (text) => expect(looksLikeSecret(text)).toBe(true));
  test("ordinary prose", () => {
    expect(looksLikeSecret("We discussed the token economy and secret sauce of the product.")).toBe(false);
  });
});

describe("frontmatter", () => {
  test("parse and strip", () => {
    const text = "---\ntitle: Call\ntags:\n  kind: meeting\n---\n\nBody line";
    expect(parseFrontmatter(text)).toEqual({ title: "Call", tags: "", "tags.kind": "meeting" });
    expect(stripFrontmatter(text)).toBe("Body line");
  });
  test("an unclosed block is no frontmatter", () => {
    expect(parseFrontmatter("---\nmindgraph: private\nBody")).toEqual({});
    expect(stripFrontmatter("---\nmindgraph: private\nBody")).toBe("---\nmindgraph: private\nBody");
  });
});
