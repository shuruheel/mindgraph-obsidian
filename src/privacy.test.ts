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

describe("after the B2 review", () => {
  test("the private flag is found past 200 lines, with a comment, or in a list", () => {
    const long = `---\n${Array.from({ length: 250 }, (_, i) => `k${i}: v`).join("\n")}\nmindgraph: private\n---\nBody`;
    expect(eligibility(note("Reading/a.md", long), rules)).toEqual({ ok: false, reason: "private" });
    expect(eligibility(note("Reading/b.md", "---\nmindgraph: private # keep out\n---\nBody"), rules).ok).toBe(false);
    expect(eligibility(note("Reading/c.md", "---\nmindgraph: [skip]\n---\nBody"), rules).ok).toBe(false);
    expect(eligibility(note("Reading/d.md", "---\nmindgraph:\n  - private\n---\nBody"), rules).ok).toBe(false);
  });

  test.each([
    "hf_abcdefghijklmnopqrstuvwxyz0123456789",
    "SG.abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwx",
    "whsec_abcdefghijklmnopqrstuvwxyz012345",
    "xapp-1-A0123456789-abcdefghijklmnopqrstuvwxyz",
    "https://hooks.slack.com/services/T0000/B0000/abcdefghijklmnopqrstuvwx",
    "DefaultEndpointsProtocol=https;AccountKey=abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGH==",
    "SK0123456789abcdef0123456789abcdef",
    "AWS secret access key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
    "**Password:** hunter2hunter",
    "| password | correcthorse |",
  ])("catches %s", (text) => {
    expect(looksLikeSecret(text)).toBe(true);
  });

  test.each(["Reset your password: go to settings", "The password field is required.", "Our AWS secret sauce is speed."])(
    "leaves prose alone: %s",
    (text) => {
      expect(looksLikeSecret(text)).toBe(false);
    },
  );
});
