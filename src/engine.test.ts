import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import type { Destination } from "./destination";
import { SyncEngine, type Blocker, type EngineDeps, type EngineState } from "./engine";
import type { Manifest } from "./manifest";
import type { MemoryPort, RememberInput, VaultFile } from "./sync";

class FakeVault {
  files_ = new Map<string, { text: string; mtime: number }>();
  reads: string[] = [];
  set(path: string, text: string, mtime: number) {
    this.files_.set(path, { text, mtime });
  }
  files(): VaultFile[] {
    return [...this.files_].map(([path, f]) => ({ path, title: path.split("/").pop()!.replace(/\.md$/, ""), mtime: f.mtime }));
  }
  async read(path: string) {
    this.reads.push(path);
    return this.files_.get(path)!.text;
  }
}

class FakeMemory implements MemoryPort {
  items = new Map<string, RememberInput>();
  failWith: { status?: number } | null = null;
  async remember(input: RememberInput) {
    if (this.failWith) throw this.failWith;
    this.items.set(input.custom_id, input);
    return `uid:${input.custom_id}`;
  }
  async forget(id: string) {
    if (this.failWith) throw this.failWith;
    this.items.delete(id);
  }
}

function setup(over: Partial<EngineDeps> = {}) {
  const vault = new FakeVault();
  const memory = new FakeMemory();
  const storage = new Map<string, unknown>();
  const states: EngineState[] = [];
  const blockers: Blocker[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  let members: number | null = 1;
  let folders = [{ path: "Notes", level: "search" as const }];
  let id = 0;
  const dest: Destination = {
    key: "https://api|org",
    spaceUid: "space:agent:mcp:mindgraph-obsidian:u1",
    memory,
    documents: {
      ingest: async () => ({ uid: "doc", jobId: "" }),
      job: async () => "done",
      describe: async () => null,
      remove: async () => {},
      list: async () => [],
    },
    related: async () => ({ graph: { nodes: [] } }) as never,
    graph: { follow: async () => [] },
    provenance: async () => [],
    listDocuments: async () => [],
  };
  const deps: EngineDeps = {
    vault,
    store: {
      load: (key) => (storage.has(key) ? structuredClone(storage.get(key)) : null),
      save: (key, value) => void storage.set(key, structuredClone(value)),
    },
    destination: () => dest,
    rules: () => ({ folders, excluded: [".obsidian"], caseInsensitive: false }),
    vaultId: () => "v1",
    signedOut: () => false,
    isSender: () => true,
    memberCount: async () => members,
    sha256: async (t) => createHash("sha256").update(t).digest("hex"),
    newId: () => `n${++id}`,
    now: () => 1_000,
    setTimer: (fn, ms) => timers.push({ fn, ms }),
    clearTimer: () => {},
    onChange: (s) => states.push(s),
    onBlocker: (b) => blockers.push(b),
    ...over,
  };
  return {
    engine: new SyncEngine(deps),
    vault,
    memory,
    states,
    blockers,
    timers,
    stored: () => (storage.get("manifest:https://api|org") ?? null) as Manifest | null,
    storage,
    setMembers: (n: number | null) => (members = n),
    setFolders: (f: typeof folders) => (folders = f),
  };
}

describe("SyncEngine", () => {
  test("reads shared notes into the personal Space and ends up to date", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    t.vault.set("Private/b.md", "Beta", 2);
    await t.engine.run();
    expect([...t.memory.items.values()].map((i) => i.space_uid)).toEqual(["space:agent:mcp:mindgraph-obsidian:u1"]);
    expect(t.engine.snapshot().status).toEqual({ kind: "up_to_date" });
    expect(t.engine.snapshot().readCount).toBe(1);
    expect(t.vault.reads).not.toContain("Private/b.md");
  });

  test("an unchanged note is not read again", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    await t.engine.run();
    t.vault.reads = [];
    await t.engine.run();
    expect(t.vault.reads).toEqual([]);
  });

  test("a team organization, or an unknown member count, sends nothing (D16)", async () => {
    for (const count of [2, null]) {
      const t = setup();
      t.setMembers(count);
      t.vault.set("Notes/a.md", "Alpha", 1);
      await t.engine.run();
      expect(t.memory.items.size).toBe(0);
      expect(t.engine.snapshot().status).toEqual({ kind: "needs_you" });
      expect(t.blockers).toEqual([count === 2 ? "team_organization" : "organization_unknown"]);
    }
  });

  test("a device that did not set up sharing sends nothing (D11)", async () => {
    const t = setup({ isSender: () => false });
    t.vault.set("Notes/a.md", "Alpha", 1);
    await t.engine.run();
    expect(t.memory.items.size).toBe(0);
    expect(t.blockers).toEqual(["other_sender"]);
  });

  test("offline keeps pending removals and backs off", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    await t.engine.run();
    t.setFolders([]); // Stop sharing
    t.memory.failWith = { status: 0 };
    await t.engine.run();
    expect(t.engine.snapshot().status.kind).toBe("offline");
    expect(t.stored()!.pending).toHaveLength(1);
    expect(t.timers.at(-1)!.ms).toBe(60_000);
    t.memory.failWith = null;
    await t.engine.run();
    expect(t.memory.items.size).toBe(0);
    expect(t.stored()!.pending).toHaveLength(0);
    expect(t.engine.snapshot().status).toEqual({ kind: "up_to_date" });
  });

  test("signed out and out of credits are blockers with one notice each", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    t.memory.failWith = { status: 402 };
    await t.engine.run();
    await t.engine.run();
    expect(t.engine.snapshot().status).toEqual({ kind: "out_of_credits" });
    expect(t.blockers).toEqual(["out_of_credits"]);
    t.memory.failWith = { status: 401 };
    await t.engine.run();
    expect(t.blockers).toEqual(["out_of_credits", "signed_out"]);
    t.memory.failWith = null;
    await t.engine.checkAll();
    expect(t.engine.snapshot().status).toEqual({ kind: "up_to_date" });
    expect(t.engine.snapshot().blockers).toEqual([]);
  });

  test("pause stops before the next note and resume finishes", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    t.vault.set("Notes/b.md", "Beta", 2);
    const original = t.memory.remember.bind(t.memory);
    t.memory.remember = async (input) => {
      const uid = await original(input);
      t.engine.pause();
      return uid;
    };
    await t.engine.run();
    expect(t.memory.items.size).toBe(1);
    expect(t.engine.snapshot().status).toEqual({ kind: "paused" });
    t.memory.remember = original;
    t.engine.resume();
    await t.engine.run();
    expect(t.memory.items.size).toBe(2);
  });

  test("a rename keeps the note's ids", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    await t.engine.run();
    const before = [...t.memory.items.keys()];
    t.vault.files_.delete("Notes/a.md");
    t.vault.set("Notes/renamed.md", "Alpha", 1);
    t.engine.renamed("Notes/a.md", "Notes/renamed.md");
    await t.engine.run();
    expect([...t.memory.items.keys()]).toEqual(before);
    expect(t.memory.items.get(before[0])!.label).toBe("renamed");
  });
});

describe("SyncEngine after the B2 review", () => {
  test("a team organization or Pause still removes notes", async () => {
    for (const block of ["team", "pause"] as const) {
      const t = setup();
      t.vault.set("Notes/a.md", "Alpha", 1);
      await t.engine.run();
      expect(t.memory.items.size).toBe(1);
      if (block === "team") {
        t.setMembers(2);
        await t.engine.checkAll();
      } else t.engine.pause();
      t.vault.set("Notes/a.md", "---\nmindgraph: private\n---\nAlpha", 2);
      t.vault.set("Notes/b.md", "Beta", 3);
      await t.engine.run();
      expect(t.memory.items.size).toBe(0);
    }
  });

  test("no network for the member count is offline, not 'unknown'", async () => {
    const t = setup({
      memberCount: async () => {
        throw { status: 0 };
      },
    });
    t.vault.set("Notes/a.md", "Alpha", 1);
    await t.engine.run();
    expect(t.engine.snapshot().status.kind).toBe("offline");
    expect(t.engine.snapshot().blockers).toEqual([]);
    expect(t.timers.at(-1)?.ms).toBe(60_000);
  });

  test("an unknown member count retries on its own", async () => {
    const t = setup();
    t.setMembers(null);
    await t.engine.run();
    expect(t.engine.snapshot().blockers).toContain("organization_unknown");
    expect(t.timers.at(-1)?.ms).toBe(60_000);
  });

  test("the panel may query only after the check passed, on reading devices too", async () => {
    const t = setup({ isSender: () => false });
    expect(t.engine.canQuery("https://api|org")).toBe(false);
    await t.engine.run();
    expect(t.engine.canQuery("https://api|org")).toBe(true);
    expect(t.memory.items.size).toBe(0);
  });

  test("past 2,000 new notes the rest follow in the next pass", async () => {
    const t = setup();
    for (let i = 0; i < 2001; i++) t.vault.set(`Notes/n${i}.md`, `Note ${i}`, i + 1);
    await t.engine.run();
    expect(t.memory.items.size).toBe(2000);
    expect(t.engine.snapshot().status).toEqual({ kind: "reading", done: 2000, total: 2001 });
    const next = t.timers.at(-1)!;
    expect(next.ms).toBe(60_000);
    next.fn();
    await t.engine.run();
    expect(t.memory.items.size).toBe(2001);
  });

  test("after dispose nothing more is scheduled or sent", async () => {
    const t = setup();
    t.engine.dispose();
    t.vault.set("Notes/a.md", "Alpha", 1);
    t.engine.schedule();
    await t.engine.run();
    expect(t.timers).toEqual([]);
    expect(t.memory.items.size).toBe(0);
  });

  test("sign-out keeps this destination's records unless they were removed", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    await t.engine.run();
    t.engine.reset();
    expect(t.stored()?.notes["Notes/a.md"]).toBeDefined();
    t.engine.reset(true);
    expect(t.stored()).toBeNull();
  });

  test("a pass from before a sign-out saves nothing after it", async () => {
    const t = setup();
    t.vault.set("Notes/a.md", "Alpha", 1);
    const original = t.memory.remember.bind(t.memory);
    t.memory.remember = async (input) => {
      const uid = await original(input);
      t.engine.reset(true);
      return uid;
    };
    await t.engine.run();
    expect(t.stored()).toBeNull();
  });
});
