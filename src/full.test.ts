import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import { emptyManifest, type Manifest } from "./manifest";
import type { EligibilityRules } from "./privacy";
import {
  FULL_QUIET_MS,
  reconcile,
  renameNote,
  sourceUri,
  type DocumentInput,
  type DocumentPort,
  type Journal,
  type JournalEntry,
  type MemoryPort,
  type ReadState,
  type VaultFile,
} from "./sync";

const DEST = "https://api.mindgraph.cloud|org-1";
const rules: EligibilityRules = {
  folders: [{ path: "Projects", level: "full", kind: "meeting_notes" }],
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

const memory: MemoryPort = {
  remember: async () => {
    throw new Error("Full notes are never remembered as sections");
  },
  forget: async () => {},
};

/** A server: Documents by uid, one job each; identical text is reused
 * whatever its read status or address, as the real server does. */
class FakeDocuments implements DocumentPort {
  docs = new Map<string, DocumentInput & { state: ReadState }>();
  forgotten = new Set<string>();
  calls: string[] = [];
  /** The next ingest is applied but its answer is lost. */
  loseNext = false;
  private next = 0;
  async ingest(input: DocumentInput) {
    for (const [uid, doc] of this.docs) {
      if (doc.content === input.content) {
        this.calls.push(`reuse ${uid}`);
        return { uid, jobId: "" };
      }
    }
    const uid = `doc${++this.next}`;
    this.docs.set(uid, { ...input, state: "running" });
    this.calls.push(`ingest ${uid}`);
    if (this.loseNext) {
      this.loseNext = false;
      throw { status: 0, code: "unreachable" };
    }
    return { uid, jobId: `job-${uid}` };
  }
  async job(id: string) {
    const uid = id.replace(/^job-/, "");
    if (this.forgotten.has(uid)) return "unknown" as const;
    return this.docs.get(uid)?.state ?? ("unknown" as const);
  }
  async describe(uid: string) {
    const doc = this.docs.get(uid);
    return doc ? { sourceUri: doc.source_uri, state: doc.state } : null;
  }
  async remove(uid: string) {
    this.calls.push(`remove ${uid}`);
    this.docs.delete(uid);
  }
  async list(prefix: string) {
    return [...this.docs].filter(([, d]) => d.source_uri.startsWith(prefix)).map(([uid]) => uid);
  }
  finish(uid: string, state: "done" | "failed") {
    this.docs.get(uid)!.state = state;
  }
}

function journal(): Journal & { map: Record<string, JournalEntry> } {
  const map: Record<string, JournalEntry> = {};
  return {
    map,
    recall: (p) => map[p],
    add: (p, e) => void (map[p] = e),
    entries: () => Object.entries(map),
  };
}

let n = 0;
let clock = 0;
const opts = (docs: FakeDocuments, over: Record<string, unknown> = {}) => ({
  vaultId: "v1",
  spaceUid: "space:agent:mcp:mindgraph-obsidian:u1",
  rules,
  sha256: async (t: string) => createHash("sha256").update(t).digest("hex"),
  newId: () => `note${++n}`,
  now: () => clock,
  documents: docs,
  ...over,
});

const versions = (m: Manifest, path: string) =>
  (m.notes[path].documents ?? []).map((v) => `${v.uid}:${v.state}`);

describe("Full (spec D6)", () => {
  test("a note becomes one Document in the personal Space, addressed by its stable id", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    vault.set("Projects/Acme call.md", "---\ntags: x\n---\nAcme wants annual billing.", 1);
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    const report = await reconcile(m, vault, memory, opts(docs));
    expect(report.sent).toEqual(["Projects/Acme call.md"]);
    expect(report.reading).toBe(1);
    expect(docs.docs.get("doc1")).toEqual({
      content: "Acme wants annual billing.",
      title: "Acme call",
      source_uri: sourceUri("v1", "note1"),
      content_type: "meeting_notes",
      space_uid: "space:agent:mcp:mindgraph-obsidian:u1",
      state: "running",
    });
    expect(versions(m, "Projects/Acme call.md")).toEqual(["doc1:reading"]);
    expect(m.createdDocs).toEqual(["doc1"]);
  });

  test("an edit waits 30 quiet minutes, then replaces the old version once read", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "First text.", 1);
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc1", "done");
    await reconcile(m, vault, memory, opts(docs));
    expect(versions(m, "Projects/a.md")).toEqual(["doc1:ready"]);

    vault.set("Projects/a.md", "Second text.", 100);
    clock = 100 + FULL_QUIET_MS - 1;
    const early = await reconcile(m, vault, memory, opts(docs));
    expect(early.sent).toEqual([]);
    expect(early.nextAt).toBe(100 + FULL_QUIET_MS);

    clock = 100 + FULL_QUIET_MS;
    await reconcile(m, vault, memory, opts(docs));
    expect(versions(m, "Projects/a.md")).toEqual(["doc1:ready", "doc2:reading"]);
    expect(docs.calls).not.toContain("remove doc1");

    docs.finish("doc2", "done");
    await reconcile(m, vault, memory, opts(docs));
    expect(versions(m, "Projects/a.md")).toEqual(["doc2:ready"]);
    expect(docs.calls).toContain("remove doc1");
    expect(m.createdDocs).toEqual(["doc2"]);
  });

  test("a failed or partial read is removed and the note keeps its previous version", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "First text.", 1);
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc1", "done");
    vault.set("Projects/a.md", "Second text.", 2);
    clock = 2 + FULL_QUIET_MS;
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc2", "failed");
    const report = await reconcile(m, vault, memory, opts(docs));
    expect(report.couldntRead).toEqual(["Projects/a.md"]);
    expect(versions(m, "Projects/a.md")).toEqual(["doc1:ready"]);
    expect(m.notes["Projects/a.md"].couldntRead).toBe(true);
    expect(docs.calls).toContain("remove doc2");
    expect(docs.docs.has("doc1")).toBe(true);
    // The same text is not read again until it changes.
    const again = await reconcile(m, vault, memory, opts(docs));
    expect(again.sent).toEqual([]);
  });

  test("a Document two notes share is deleted only when neither uses it, and never one this vault did not create", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Same words.", 1);
    vault.set("Projects/b.md", "Same words.", 2);
    await reconcile(m, vault, memory, opts(docs));
    expect(docs.calls).toEqual(["ingest doc1", "reuse doc1"]);
    docs.finish("doc1", "done");
    vault.files_.delete("Projects/b.md");
    await reconcile(m, vault, memory, opts(docs));
    expect(docs.docs.has("doc1")).toBe(true);
    vault.files_.delete("Projects/a.md");
    await reconcile(m, vault, memory, opts(docs));
    expect(docs.docs.has("doc1")).toBe(false);

    // Identical text another vault created: reused, and left alone on removal.
    const other = new FakeDocuments();
    await other.ingest({ content: "Theirs.", title: "x", source_uri: "obsidian://v2/z", space_uid: "s" });
    vault.set("Projects/c.md", "Theirs.", 3);
    await reconcile(m, vault, memory, opts(other));
    vault.files_.delete("Projects/c.md");
    await reconcile(m, vault, memory, opts(other));
    expect(other.docs.has("doc1")).toBe(true);
    expect(other.calls).not.toContain("remove doc1");
  });

  test("a removal that arrives while a read runs waits for the job to settle", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(m, vault, memory, opts(docs));
    vault.set("Projects/a.md", "---\nmindgraph: private\n---\nText.", 2);
    await reconcile(m, vault, memory, opts(docs));
    expect(m.notes["Projects/a.md"]).toBeUndefined();
    expect(docs.calls).not.toContain("remove doc1");
    expect(m.pending.map((p) => p.customId)).toEqual(["document:doc1"]);
    docs.finish("doc1", "done");
    await reconcile(m, vault, memory, opts(docs));
    expect(docs.calls).toContain("remove doc1");
    expect(m.pending).toEqual([]);
  });

  test("a rename keeps the Document and reads nothing again", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc1", "done");
    renameNote(m, "Projects/a.md", "Projects/b.md");
    vault.files_.delete("Projects/a.md");
    vault.set("Projects/b.md", "Text.", 1);
    const report = await reconcile(m, vault, memory, opts(docs));
    expect(report.sent).toEqual([]);
    expect(versions(m, "Projects/b.md")).toEqual(["doc1:ready"]);
    expect(docs.calls).toEqual(["ingest doc1"]);
  });

  test("a crash between ingest and save is recovered: the retry reuses the Document and owns it", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const j = journal();
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(emptyManifest(DEST), vault, memory, opts(docs, { journal: j }));
    // The manifest was never saved; the journal was.
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts(docs, { journal: j }));
    expect(docs.calls).toEqual(["ingest doc1", "reuse doc1"]);
    expect(m.notes["Projects/a.md"].noteId).toBe("note1");
    expect(m.createdDocs).toEqual(["doc1"]);
  });

  test("a crash that left a Document for a note now private is found by source_uri and removed", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const j = journal();
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(emptyManifest(DEST), vault, memory, opts(docs, { journal: j }));
    docs.finish("doc1", "done");
    vault.set("Projects/a.md", "---\nmindgraph: private\n---\nText.", 2);
    const m = emptyManifest(DEST);
    await reconcile(m, vault, memory, opts(docs, { journal: j }));
    expect(docs.docs.has("doc1")).toBe(false);
    expect(j.map["Projects/a.md"].document).toBe(false);
  });

  test("Search only: a crash left sections for a note that is now private; they are forgotten", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const j = journal();
    const forgotten: string[] = [];
    const sections: MemoryPort = {
      remember: async () => "uid",
      forget: async (id) => void forgotten.push(id),
    };
    const search = { ...opts(new FakeDocuments(), { journal: j }), rules: { ...rules, folders: [{ path: "Projects", level: "search" as const }] } };
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(emptyManifest(DEST), vault, sections, search);
    vault.set("Projects/a.md", "---\nmindgraph: private\n---\nText.", 2);
    await reconcile(emptyManifest(DEST), vault, sections, search);
    expect(forgotten).toEqual(["obsidian:v1:note1#0"]);
  });

  test("review 1: a lost answer, then the same text again: the reused Document is ours and still being read", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "First.", 1);
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc1", "done");
    await reconcile(m, vault, memory, opts(docs));
    vault.set("Projects/a.md", "Second.", 2);
    clock = 2 + FULL_QUIET_MS;
    docs.loseNext = true;
    await expect(reconcile(m, vault, memory, opts(docs))).rejects.toThrow();
    await reconcile(m, vault, memory, opts(docs));
    // doc2 is still being read: doc1 stays until it is.
    expect(versions(m, "Projects/a.md")).toEqual(["doc1:ready", "doc2:reading"]);
    expect(docs.docs.has("doc1")).toBe(true);
    expect(m.createdDocs).toContain("doc2");
    // Private: both go.
    vault.set("Projects/a.md", "---\nmindgraph: private\n---\nSecond.", 3);
    docs.finish("doc2", "done");
    await reconcile(m, vault, memory, opts(docs));
    expect([...docs.docs.keys()]).toEqual([]);
  });

  test("review 2: a lost first answer, then an edit: the first Document is swept from the note's address", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    const j = journal();
    vault.set("Projects/a.md", "First draft.", 1);
    docs.loseNext = true;
    await expect(reconcile(m, vault, memory, opts(docs, { journal: j }))).rejects.toThrow();
    vault.set("Projects/a.md", "Second draft.", 2);
    await reconcile(m, vault, memory, opts(docs, { journal: j }));
    expect(docs.docs.has("doc1")).toBe(false);
    expect(versions(m, "Projects/a.md")).toEqual(["doc2:reading"]);
  });

  test("review 3: a job the server forgot is judged by the Document, not counted as failed", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc1", "done");
    docs.forgotten.add("doc1");
    const report = await reconcile(m, vault, memory, opts(docs));
    expect(report.couldntRead).toEqual([]);
    expect(versions(m, "Projects/a.md")).toEqual(["doc1:ready"]);
    expect(docs.docs.has("doc1")).toBe(true);
  });

  test("review 4: a removal waiting on a read is reported, so the engine polls it", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Text.", 1);
    await reconcile(m, vault, memory, opts(docs));
    vault.files_.delete("Projects/a.md");
    const report = await reconcile(m, vault, memory, opts(docs));
    expect(report.waiting).toBe(1);
  });

  test("review 5: identical text another vault created is never claimed, even after a failed first send", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    await docs.ingest({ content: "Template.", title: "x", source_uri: "obsidian://v2/z", space_uid: "s" });
    docs.finish("doc1", "done");
    const m = emptyManifest(DEST);
    const j = journal();
    vault.set("Projects/a.md", "Template.", 1);
    j.add("Projects/a.md", { noteId: "note9", ids: [], document: true });
    await reconcile(m, vault, memory, opts(docs, { journal: j }));
    expect(m.createdDocs ?? []).toEqual([]);
    vault.files_.delete("Projects/a.md");
    await reconcile(m, vault, memory, opts(docs, { journal: j }));
    expect(docs.docs.has("doc1")).toBe(true);
  });

  test("review 6: an emptied Full note removes its Document", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Something sensitive.", 1);
    await reconcile(m, vault, memory, opts(docs));
    docs.finish("doc1", "done");
    await reconcile(m, vault, memory, opts(docs));
    vault.set("Projects/a.md", "", 2);
    await reconcile(m, vault, memory, opts(docs));
    expect(docs.docs.has("doc1")).toBe(false);
    expect(versions(m, "Projects/a.md")).toEqual([]);
  });

  test("review 7 and 9: a reused Document still being read is reading, and a new read clears Couldn't read", async () => {
    n = 0;
    clock = 0;
    const vault = new FakeVault();
    const docs = new FakeDocuments();
    const m = emptyManifest(DEST);
    vault.set("Projects/a.md", "Same.", 1);
    vault.set("Projects/b.md", "Same.", 2);
    await reconcile(m, vault, memory, opts(docs));
    expect(versions(m, "Projects/b.md")).toEqual(["doc1:reading"]);
    docs.finish("doc1", "failed");
    await reconcile(m, vault, memory, opts(docs));
    expect(m.notes["Projects/a.md"].couldntRead).toBe(true);
    vault.set("Projects/a.md", "New text.", 3);
    clock = 3 + FULL_QUIET_MS;
    await reconcile(m, vault, memory, opts(docs));
    expect(m.notes["Projects/a.md"].couldntRead).toBe(false);
  });

  test("without a document port, Full folders send nothing", async () => {
    n = 0;
    const vault = new FakeVault();
    vault.set("Projects/a.md", "Text.", 1);
    const m = emptyManifest(DEST);
    const report = await reconcile(m, vault, memory, opts(new FakeDocuments(), { documents: undefined }));
    expect(report.sent).toEqual([]);
    expect(m.notes).toEqual({});
  });
});
