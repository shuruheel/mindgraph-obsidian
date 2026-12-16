import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { emptyManifest } from "./manifest";
import type { EligibilityRules } from "./privacy";
import { customId, FatalSyncError, reconcile, renameNote, type MemoryPort, type RememberInput, type VaultFile } from "./sync";

const DEST = "https://api.mindgraph.cloud|org-1";
const rules: EligibilityRules = {
  folders: [{ path: "Notes", level: "search" }],
  excluded: [".obsidian"],
  caseInsensitive: false,
};

class FakeVault {
  files_ = new Map<string, { text: string; mtime: number }>();
  set(path: string, text: string, mtime: number) {
    this.files_.set(path, { text, mtime });
  }
  files(): VaultFile[] {
    return [...this.files_].map(([path, f]) => ({ path, title: path.split("/").pop()!.replace(/\.md$/, ""), mtime: f.mtime }));
  }
  async read(path: string) {
    return this.files_.get(path)!.text;
  }
}

class FakeMemory implements MemoryPort {
  items = new Map<string, RememberInput>();
  calls: string[] = [];
  failWith: { status?: number; code?: string } | null = null;
  async remember(input: RememberInput) {
    if (this.failWith) throw this.failWith;
    this.calls.push(`remember ${input.custom_id}`);
    this.items.set(input.custom_id, input);
    return `uid:${input.custom_id}`;
  }
  async forget(id: string) {
    if (this.failWith) throw this.failWith;
    this.calls.push(`forget ${id}`);
    this.items.delete(id);
  }
}

let n = 0;
const opts = () => ({
  vaultId: "v1",
  spaceUid: "space:agent:user-1",
  rules,
  sha256: async (t: string) => createHash("sha256").update(t).digest("hex"),
  newId: () => `note${++n}`,
  now: () => 1000,
});

describe("reconcile", () => {
  test("sends eligible notes into the personal Space and skips the rest", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha body", 2);
    vault.set("Notes/private.md", "---\nmindgraph: private\n---\nHidden", 3);
    vault.set("Notes/key.md", "AKIAABCDEFGHIJKLMNOP", 4);
    vault.set("Journal/b.md", "Not shared", 5);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    const report = await reconcile(m, vault, memory, opts());
    expect(report.sent).toEqual(["Notes/a.md"]);
    expect(report.skipped).toEqual({ "Notes/private.md": "private", "Notes/key.md": "secret" });
    expect([...memory.items.keys()]).toEqual([customId("v1", "note1", 0)]);
    const item = memory.items.get("obsidian:v1:note1#0")!;
    expect(item.space_uid).toBe("space:agent:user-1");
    expect(item.text).toBe("Alpha body");
    expect(item.label).toBe("a");
    expect(Object.keys(item).sort()).toEqual(["custom_id", "label", "space_uid", "text"]);
    expect(m.notes["Notes/a.md"].uids).toEqual(["uid:obsidian:v1:note1#0"]);
    // Nothing from the ineligible notes reached the server.
    expect(JSON.stringify([...memory.items.values()])).not.toMatch(/Hidden|AKIA|Not shared/);
  });

  test("an unchanged note is not re-sent; an edit re-sends under the same ids", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha body", 2);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts());
    memory.calls = [];
    await reconcile(m, vault, memory, opts());
    expect(memory.calls).toEqual([]);
    vault.set("Notes/a.md", "Alpha body, edited", 3);
    await reconcile(m, vault, memory, opts());
    expect(memory.calls).toEqual(["remember obsidian:v1:note1#0"]);
    expect(memory.items.get("obsidian:v1:note1#0")!.text).toBe("Alpha body, edited");
  });

  test("a note made private by hand is removed", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha body", 2);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts());
    vault.set("Notes/a.md", "---\nmindgraph: private\n---\nAlpha body", 3);
    const report = await reconcile(m, vault, memory, opts());
    expect(report.removed).toEqual(["Notes/a.md"]);
    expect(memory.items.size).toBe(0);
    expect(m.notes).toEqual({});
  });

  test("deleting a note or unsharing its folder removes it", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha", 2);
    vault.set("Notes/b.md", "Beta", 2);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts());
    vault.files_.delete("Notes/a.md");
    await reconcile(m, vault, memory, opts());
    expect([...memory.items.keys()]).toEqual(["obsidian:v1:note2#0"]);
    await reconcile(m, vault, memory, { ...opts(), rules: { ...rules, folders: [] } });
    expect(memory.items.size).toBe(0);
  });

  test("a shrinking note forgets its extra sections", async () => {
    n = 0;
    const vault = new FakeVault();
    const big = Array.from({ length: 6 }, (_, i) => `## Part ${i}\n\n${"word ".repeat(400)}`).join("\n\n");
    vault.set("Notes/a.md", big, 2);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts());
    expect(memory.items.size).toBeGreaterThan(1);
    vault.set("Notes/a.md", "Short now", 3);
    await reconcile(m, vault, memory, opts());
    expect([...memory.items.keys()]).toEqual(["obsidian:v1:note1#0"]);
  });

  test("removals survive an outage and run first, against their own destination only", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha", 2);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts());
    vault.files_.delete("Notes/a.md");
    memory.failWith = { status: 503 };
    await expect(reconcile(m, vault, memory, opts())).rejects.toBeInstanceOf(FatalSyncError);
    expect(m.pending).toEqual([{ customId: "obsidian:v1:note1#0", destination: DEST }]);
    m.pending.push({ customId: "obsidian:v1:other#0", destination: "https://elsewhere|org-2" });
    memory.failWith = null;
    await reconcile(m, vault, memory, opts());
    expect(memory.items.size).toBe(0);
    expect(m.pending).toEqual([{ customId: "obsidian:v1:other#0", destination: "https://elsewhere|org-2" }]);
  });

  test("out of credits and sign-out stop the pass", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha", 2);
    const memory = new FakeMemory();
    memory.failWith = { status: 401 };
    await expect(reconcile(emptyManifest(DEST), vault, memory, opts())).rejects.toMatchObject({ kind: "signed_out" });
    memory.failWith = { status: 402 };
    await expect(reconcile(emptyManifest(DEST), vault, memory, opts())).rejects.toMatchObject({ kind: "out_of_credits" });
  });

  test("a first share sends the newest notes up to the cap", async () => {
    n = 0;
    const vault = new FakeVault();
    for (let i = 0; i < 5; i++) vault.set(`Notes/n${i}.md`, `Note ${i}`, i);
    const memory = new FakeMemory();
    const report = await reconcile(emptyManifest(DEST), vault, memory, { ...opts(), firstShareCap: 2 });
    expect(report.sent).toEqual(["Notes/n4.md", "Notes/n3.md"]);
    expect(report.deferred).toBe(3);
  });

  test("a rename keeps the ids and re-sends the new path", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Notes/a.md", "Alpha", 2);
    const memory = new FakeMemory();
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts());
    vault.files_.delete("Notes/a.md");
    vault.set("Notes/renamed.md", "Alpha", 2);
    renameNote(m, "Notes/a.md", "Notes/renamed.md");
    memory.calls = [];
    await reconcile(m, vault, memory, opts());
    expect(memory.calls).toEqual(["remember obsidian:v1:note1#0"]);
    expect(memory.items.get("obsidian:v1:note1#0")!.label).toBe("renamed");
  });
});
