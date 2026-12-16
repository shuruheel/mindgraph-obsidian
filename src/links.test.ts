import { mkdtempSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { linkCheck } from "./links";
import { placement, type EligibilityRules } from "./privacy";

describe("symbolic links (D12)", () => {
  // A real vault on disk: Shared/ holds a note, a linked folder and a linked
  // file, both pointing at Private/ outside the shared folder.
  const root = mkdtempSync(join(tmpdir(), "mg-links-"));
  const vault = join(root, "vault");
  mkdirSync(join(vault, "Shared"), { recursive: true });
  mkdirSync(join(root, "Private"));
  writeFileSync(join(vault, "Shared", "plain.md"), "x");
  writeFileSync(join(root, "Private", "diary.md"), "secret");
  symlinkSync(join(root, "Private"), join(vault, "Shared", "Linked"));
  symlinkSync(join(root, "Private", "diary.md"), join(vault, "Shared", "alias.md"));
  // The vault itself opened through a link must still work.
  symlinkSync(vault, join(root, "vault-link"));

  test("notes reached through a linked folder or a linked file count as linked", () => {
    for (const base of [vault, join(root, "vault-link")]) {
      const linked = linkCheck(base, realpathSync, false);
      expect(linked("Shared/plain.md")).toBe(false);
      expect(linked("Shared/Linked/diary.md")).toBe(true);
      expect(linked("Shared/alias.md")).toBe(true);
    }
  });

  test("a path that cannot be resolved counts as linked", () => {
    expect(linkCheck(vault, realpathSync, false)("Shared/gone.md")).toBe(true);
  });

  test("case and separators are normalised where the platform ignores case", () => {
    const fake = (p: string) => p.replace(/\//g, "\\").toUpperCase();
    expect(linkCheck("C:\\Vault", fake, true)("Notes/a.md")).toBe(false);
  });

  test("placement rules out a linked note as an excluded folder", () => {
    const rules: EligibilityRules = {
      folders: [{ path: "Shared", level: "search" }],
      excluded: [".obsidian"],
      caseInsensitive: false,
      throughLink: linkCheck(vault, realpathSync, false),
    };
    expect(placement("Shared/plain.md", rules).ok).toBe(true);
    expect(placement("Shared/Linked/diary.md", rules)).toEqual({ ok: false, reason: "excluded_folder" });
  });
});
