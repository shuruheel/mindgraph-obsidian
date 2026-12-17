import { describe, expect, test } from "vitest";
import { TFile, TFolder } from "obsidian";
import MindGraphPlugin from "./main";

/** A vault tree from paths, built from the stub's TFile and TFolder. */
function tree(paths: string[]): { root: TFolder; byPath: Map<string, TFolder> } {
  const mk = (path: string): TFolder => Object.assign(new TFolder(), { path, children: [] as unknown[] }) as TFolder;
  const root = mk("");
  const byPath = new Map<string, TFolder>([["", root]]);
  for (const path of paths) {
    const parts = path.split("/");
    let parent = root;
    for (let i = 1; i < parts.length; i++) {
      const p = parts.slice(0, i).join("/");
      let folder = byPath.get(p);
      if (!folder) {
        folder = mk(p);
        byPath.set(p, folder);
        (parent.children as unknown[]).push(folder);
      }
      parent = folder;
    }
    const name = parts[parts.length - 1];
    const file = Object.assign(new TFile(), { path, extension: name.split(".").pop(), basename: name.replace(/\.[^.]+$/, "") });
    (parent.children as unknown[]).push(file);
  }
  return { root, byPath };
}

function plugin(paths: string[], folders: { path: string; level: "search" | "full" }[]) {
  const { root, byPath } = tree(paths);
  const listed: string[] = [];
  const vault = {
    configDir: ".obsidian",
    getRoot: () => root,
    getFolderByPath: (p: string) => byPath.get(p) ?? null,
    getMarkdownFiles: () => {
      listed.push("getMarkdownFiles");
      return [];
    },
  };
  const p = Object.create(MindGraphPlugin.prototype) as MindGraphPlugin;
  Object.assign(p, { app: { vault }, settings: { folders } });
  (p as unknown as { rules: () => unknown }).rules = () => ({ folders, excluded: [".obsidian"], caseInsensitive: false });
  return { p, listed };
}

describe("only shared folders are walked (directory review: vault enumeration)", () => {
  const paths = ["Projects/a.md", "Projects/Deep/b.md", "Projects/c.png", "Journal/private.md", ".obsidian/x.md", "top.md"];

  test("a shared folder lists its notes, subfolders included, and nothing else", () => {
    const { p, listed } = plugin(paths, [{ path: "Projects", level: "full" }]);
    expect(p.sharedNotes().map((f) => f.path).sort()).toEqual(["Projects/Deep/b.md", "Projects/a.md"]);
    expect(listed).toEqual([]);
  });

  test("sharing the whole vault walks from the root, skipping the config folder", () => {
    const { p } = plugin(paths, [{ path: "", level: "search" }]);
    expect(p.sharedNotes().map((f) => f.path).sort()).toEqual(["Journal/private.md", "Projects/Deep/b.md", "Projects/a.md", "top.md"]);
  });

  test("no shared folders, no notes listed", () => {
    const { p } = plugin(paths, []);
    expect(p.sharedNotes()).toEqual([]);
  });
});
