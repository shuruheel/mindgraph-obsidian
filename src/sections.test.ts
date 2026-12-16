import { describe, expect, test } from "vitest";
import { splitIntoSections, utf8Length } from "./sections";

describe("splitIntoSections", () => {
  test("a short note is one section", () => {
    expect(splitIntoSections("# Call\n\nWe agreed on annual billing.")).toEqual([
      { text: "# Call\n\nWe agreed on annual billing.", heading: "Call" },
    ]);
  });
  test("empty notes produce nothing", () => {
    expect(splitIntoSections("  \n\n")).toEqual([]);
  });
  test("every section fits the byte limit, counting multibyte text", () => {
    const para = "Ünïcödé text with emoji 🙂 and more words. ".repeat(40);
    const body = Array.from({ length: 12 }, (_, i) => `## Part ${i}\n\n${para}`).join("\n\n");
    const sections = splitIntoSections(body, 1024);
    expect(sections.length).toBeGreaterThan(5);
    for (const s of sections) expect(utf8Length(s.text)).toBeLessThanOrEqual(1024);
    // Nothing lost apart from whitespace at the joins.
    const squash = (t: string) => t.replace(/\s+/g, "");
    expect(squash(sections.map((s) => s.text).join(""))).toBe(squash(body));
  });
  test("never splits inside a word when words fit", () => {
    const body = "alpha beta gamma delta ".repeat(200);
    for (const s of splitIntoSections(body, 200)) {
      expect(s.text.startsWith(" ")).toBe(false);
      expect(/^(alpha|beta|gamma|delta)/.test(s.text)).toBe(true);
    }
  });
  test("a single word longer than the limit is split on code points", () => {
    const sections = splitIntoSections("x".repeat(3000), 1000);
    expect(sections.map((s) => s.text.length)).toEqual([1000, 1000, 1000]);
  });
  test("small sections under consecutive headings are merged", () => {
    const sections = splitIntoSections("# A\none\n# B\ntwo\n# C\nthree", 8192);
    expect(sections).toHaveLength(1);
    expect(sections[0].heading).toBe("A");
  });
});
