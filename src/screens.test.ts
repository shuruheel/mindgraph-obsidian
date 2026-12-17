// @vitest-environment happy-dom
/**
 * Acceptance fixtures (spec section 4, tests 4 and 10): each state of the UX
 * state × screen matrix that B2 builds renders its copy, and the panel makes no
 * request for a private, unshared or secret note, Ask included. Every request
 * the screens can make goes through `destination().related`, which is logged.
 */

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  MindGraphSettingTab,
  MindGraphView,
  RemoveVaultModal,
  ShareFolderModal,
  SignOutModal,
  StatusModal,
  StopSharingModal,
} from "./ui";
import { statusText, withUnconfirmed, type Blocker, type EngineState, type Status } from "./engine";

// ---- fixture world -------------------------------------------------------------

interface Note {
  path: string;
  text: string;
  mtime: number;
}

type Node = { uid: string; node_type: string; label: string; props?: Record<string, unknown>; summary?: string };

function world() {
  const notes = new Map<string, Note>();
  let active: string | null = null;
  const requests: string[] = [];
  let answer: () => Promise<unknown> = async () => ({ graph: { nodes: [] } });
  const records = new Map<string, { mtime: number; readAt: number; documents?: { uid: string; state: string }[]; couldntRead?: boolean }>();
  let follow: (handles: string[], relations: string[]) => Promise<{ uid: string; title: string; type: string; text: string }[]> = async () => [];
  let vaultDocs: { uid: string; title: string; source_uri: string; created_at: number }[] = [];
  const followed: string[][] = [];
  let state: EngineState = { status: { kind: "up_to_date" }, blockers: [], failed: {}, skippedSecrets: 0, readCount: 0 };
  let paused = false;
  let left = 0;
  let sent: string[] = [];

  const fileOf = (path: string) => {
    const n = notes.get(path)!;
    const name = path.split("/").pop()!;
    return { path, basename: name.replace(/\.md$/, ""), extension: name.split(".").pop(), stat: { mtime: n.mtime } };
  };

  const app = {
    workspace: { getActiveFile: () => (active ? fileOf(active) : null), on: () => ({}) },
    vault: {
      cachedRead: async (f: { path: string }) => notes.get(f.path)?.text ?? "Note text.",
      getAllLoadedFiles: () => [],
      configDir: ".obsidian",
    },
    metadataCache: { getFirstLinkpathDest: () => null },
    fileManager: { processFrontMatter: async () => {} },
  };

  const destination = {
    key: "https://api.mindgraph.cloud|org-1",
    spaceUid: "space:agent:mcp:mindgraph-obsidian:u1",
    memory: {} as never,
    related: async (query: string) => {
      requests.push(query);
      return answer();
    },
    graph: {
      follow: async (handles: string[], relations: string[]) => {
        followed.push([relations[0], ...handles]);
        return follow(handles, relations);
      },
    },
    provenance: async () => [],
    listDocuments: async () => vaultDocs,
  };

  const plugin = {
    settings: { destination: "cloud" as "cloud" | "server" | null, serverUrl: "", vaultId: "v1", folders: [{ path: "Projects", level: "search" }] },
    signIn: { kind: "idle" as string },
    signedIn: true,
    hasKey: false,
    sender: true,
    counts: { total: 5, read: 5 },
    configured: true,
    calls: [] as string[],
    destination: () => (plugin.configured ? destination : null),
    rules: () => ({ folders: plugin.settings.folders, excluded: [".obsidian"], caseInsensitive: false }),
    subscribe: () => () => {},
    openSettings: () => plugin.calls.push("openSettings"),
    isSignedIn: () => plugin.signedIn,
    hasServerKey: () => plugin.hasKey,
    isSender: () => plugin.sender,
    notesIn: () => Array.from({ length: plugin.counts.total }, (_, i) => ({ path: `Projects/n${i}.md`, basename: `n${i}` })),
    readIn: () => plugin.counts.read,
    signInToCloud: async () => void plugin.calls.push("signIn"),
    cancelSignIn: () => plugin.calls.push("cancelSignIn"),
    setServerKey: () => plugin.calls.push("setServerKey"),
    ensureVaultIdentity: () => {},
    saveSettings: async () => {},
    shareFolder: async (p: string, level = "search") => void plugin.calls.push(`share:${p}:${level}`),
    stopSharing: async (p: string) => void plugin.calls.push(`stop:${p}`),
    stopSharingAll: async () => {
      plugin.calls.push("stopAll");
      sent = [];
    },
    leaveDestination: async (remove: boolean) => {
      plugin.calls.push(`leave:${remove}`);
      return plugin.leaves;
    },
    leaves: true,
    gateOk: true,
    serverMoved: () => false,
    unconfirmed: [] as { path: string; level: string }[],
    unconfirmedFolders: () => plugin.unconfirmed,
    confirmFolder: async (p: string) => void plugin.calls.push(`confirm:${p}`),
    status: () => withUnconfirmed(state.status, plugin.unconfirmed.length),
    engine: {
      canQuery: () => plugin.gateOk,
      record: (path: string) => records.get(path),
      pathForNode: () => undefined,
      pathForDocument: () => undefined,
      retryRead: (path: string) => plugin.calls.push(`retry:${path}`),
      snapshot: () => state,
      isPaused: () => paused,
      sentPaths: () => sent,
      pendingCount: () => left,
      checkAll: async () => void plugin.calls.push("checkAll"),
      pause: () => plugin.calls.push("pause"),
      resume: () => plugin.calls.push("resume"),
    },
  };

  return {
    app,
    plugin,
    requests,
    note(path: string, text: string, mtime = 1) {
      notes.set(path, { path, text, mtime });
    },
    open(path: string | null) {
      active = path;
    },
    answer(fn: () => Promise<unknown>) {
      answer = fn;
    },
    nodes(nodes: Node[]) {
      answer = async () => ({ graph: { nodes }, chunks: [] });
    },
    read(path: string, mtime: number, readAt = Date.now()) {
      records.set(path, { mtime, readAt });
    },
    full(path: string, mtime: number, record: { documents?: { uid: string; state: string }[]; couldntRead?: boolean }) {
      records.set(path, { mtime, readAt: Date.now(), ...record });
    },
    follow(fn: typeof follow) {
      follow = fn;
    },
    vaultDocs(docs: typeof vaultDocs) {
      vaultDocs = docs;
    },
    followed,
    state(s: Partial<EngineState>) {
      state = { ...state, ...s };
    },
    paused(p: boolean) {
      paused = p;
    },
    left(n: number) {
      left = n;
    },
    sent(paths: string[]) {
      sent = paths;
    },
  };
}

type World = ReturnType<typeof world>;

const textOf = (el: HTMLElement) => el.textContent ?? "";
const buttons = (el: HTMLElement) => [...el.querySelectorAll("button")].map((b) => b.textContent);
const click = (el: HTMLElement, label: string) => {
  const b = [...el.querySelectorAll("button")].find((x) => x.textContent === label);
  if (!b) throw new Error(`no button ${label} in: ${buttons(el).join(", ")}`);
  b.click();
};
const flush = () => new Promise((r) => setTimeout(r, 0));

async function panel(w: World) {
  const view = new MindGraphView({ app: w.app } as never, w.plugin as never);
  await view.onOpen();
  return view;
}
const askBox = (view: MindGraphView) => (view as unknown as { contentEl: HTMLElement }).contentEl.querySelector("input.mindgraph-ask") as HTMLInputElement | null;
const contentOf = (view: MindGraphView) => (view as unknown as { contentEl: HTMLElement }).contentEl;

async function ask(view: MindGraphView, question: string) {
  const input = askBox(view)!;
  input.value = question;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
  await flush();
  await flush();
}

const SECRET = "aws_access_key_id = AKIAIOSFODNN7EXAMPLE";

beforeEach(() => {
  document.body.replaceChildren();
});
afterEach(() => {
  vi.useRealTimers();
});

// ---- status bar ------------------------------------------------------------------

describe("Status bar", () => {
  test.each<[Status, string]>([
    [{ kind: "not_set_up" }, "MindGraph · not set up"],
    [{ kind: "reading", done: 38, total: 212 }, "MindGraph · reading 38 of 212"],
    [{ kind: "needs_you" }, "MindGraph · needs you"],
    [{ kind: "up_to_date" }, "MindGraph · up to date"],
    [{ kind: "offline", since: 0 }, "MindGraph · offline"],
    [{ kind: "paused" }, "MindGraph · paused"],
    [{ kind: "out_of_credits" }, "MindGraph · out of credits"],
  ])("%o", (status, text) => {
    expect(statusText(status)).toBe(text);
  });
});

// ---- S4 related, and test 4 ----------------------------------------------------------

describe("S4 Related", () => {
  test("not set up", async () => {
    const w = world();
    w.plugin.configured = false;
    w.note("Projects/a.md", "Alpha");
    w.open("Projects/a.md");
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain("MindGraph isn't set up.");
    click(contentOf(view), "Set up MindGraph");
    expect(w.plugin.calls).toContain("openSettings");
    expect(w.requests).toEqual([]);
  });

  test.each([
    ["a note that looks like it holds a key", "Projects/keys.md", `Deploy notes\n${SECRET}`, "This note looks like it holds a password or key, so MindGraph skips it.", []],
    ["a private note", "Projects/p.md", "---\nmindgraph: private\n---\nPlans", "This note is private.", ["Share this note"]],
    ["a note outside shared folders", "Journal/today.md", "Dear diary", "This folder isn't shared.", ["Share this folder…"]],
  ])("%s: its empty state, no Ask box, and no request (test 4)", async (_name, path, body, message, actions) => {
    const w = world();
    w.note(path, body);
    w.open(path);
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain(message);
    expect(buttons(contentOf(view))).toEqual(actions);
    expect(askBox(view)).toBeNull();
    // Editing it re-renders; still nothing is sent.
    w.note(path, `${body}\nmore`, 2);
    await view.render();
    expect(w.requests).toEqual([]);
  });

  test("no note open: nothing related, Ask offered, no request", async () => {
    const w = world();
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Nothing related yet.");
    expect(askBox(view)?.placeholder).toBe("Ask about your notes…");
    expect(w.requests).toEqual([]);
  });

  test("success: rows, with this note's own items dropped; the query is title plus body", async () => {
    const w = world();
    w.note("Projects/Plan.md", "---\ntags: x\n---\nShip the plugin");
    w.open("Projects/Plan.md");
    w.nodes([
      { uid: "1", node_type: "Lesson", label: "Check locations", summary: "Keep the floors separate." },
      { uid: "2", node_type: "Space", label: "workspace mindgraph", summary: "Workspace" },
      { uid: "3", node_type: "Entity", label: "github.com/x/y" },
    ]);
    const view = await panel(w);
    const el = contentOf(view);
    expect(textOf(el)).toContain("Waiting to be read");
    expect(el.querySelector("h6")?.textContent).toBe("Related");
    expect([...el.querySelectorAll(".mindgraph-rows a")].map((a) => a.textContent)).toEqual(["Check locations"]);
    expect(w.requests).toEqual(["Plan\nShip the plugin"]);
  });

  test("status line: edited since last read, and last read", async () => {
    const w = world();
    w.note("Projects/a.md", "Alpha", 2);
    w.open("Projects/a.md");
    w.read("Projects/a.md", 1);
    let view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Edited since last read");
    w.read("Projects/a.md", 2, Date.now() - 10 * 60_000);
    view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Last read 10 min ago");
  });

  test("nothing related", async () => {
    const w = world();
    w.note("Projects/a.md", "Alpha");
    w.open("Projects/a.md");
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Nothing related yet.");
  });

  test("error, then Try again", async () => {
    const w = world();
    w.note("Projects/a.md", "Alpha");
    w.open("Projects/a.md");
    w.answer(async () => {
      throw { status: 0 };
    });
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Couldn't load related notes.");
    w.nodes([{ uid: "1", node_type: "Lesson", label: "L", summary: "s" }]);
    click(contentOf(view), "Try again");
    await flush();
    expect(textOf(contentOf(view))).toContain("Related");
    expect(w.requests).toHaveLength(2);
  });

  test("offline: earlier results for this note, marked stale", async () => {
    const w = world();
    w.note("Projects/a.md", "Alpha", 1);
    w.open("Projects/a.md");
    w.nodes([{ uid: "1", node_type: "Lesson", label: "Earlier", summary: "s" }]);
    const view = await panel(w);
    w.note("Projects/a.md", "Alpha edited", 2);
    w.answer(async () => {
      throw { status: 0 };
    });
    await view.render();
    const el = contentOf(view);
    expect(textOf(el)).toContain("Can't reach MindGraph. Showing results from just now.");
    expect([...el.querySelectorAll(".mindgraph-rows a")].map((a) => a.textContent)).toEqual(["Earlier"]);
  });
});

// ---- S5 ask ----------------------------------------------------------------------

describe("S5 Ask", () => {
  test("passages; only the typed question is sent; switching notes doesn't re-send", async () => {
    const w = world();
    w.note("Projects/a.md", "Alpha");
    w.note("Projects/b.md", "Beta");
    w.open("Projects/a.md");
    const view = await panel(w);
    w.nodes([{ uid: "1", node_type: "Observation", label: "Plan · Goals", props: { content: "Ship in January." } }]);
    await ask(view, "When do we ship?");
    const el = contentOf(view);
    expect(el.querySelector(".mindgraph-ask-header strong")?.textContent).toBe("When do we ship?");
    expect(textOf(el)).toContain("Ship in January.");
    expect(askBox(view)?.placeholder).toBe("Ask a follow-up…");
    expect(w.requests.at(-1)).toBe("When do we ship?");
    const sent = w.requests.length;
    w.open("Projects/b.md");
    await view.render();
    expect(w.requests).toHaveLength(sent);
  });

  test("moving to a private note leaves Ask and sends nothing (test 4)", async () => {
    const w = world();
    w.note("Projects/a.md", "Alpha");
    w.note("Projects/p.md", "---\nmindgraph: private\n---\nPlans");
    w.open("Projects/a.md");
    const view = await panel(w);
    await ask(view, "When do we ship?");
    const sent = w.requests.length;
    w.open("Projects/p.md");
    await view.render();
    expect(textOf(contentOf(view))).toContain("This note is private.");
    expect(askBox(view)).toBeNull();
    expect(w.requests).toHaveLength(sent);
  });

  test("nothing found", async () => {
    const w = world();
    const view = await panel(w);
    await ask(view, "Anything about zebras?");
    expect(textOf(contentOf(view))).toContain("No shared notes match.");
  });

  test("error keeps the question and offers Try again", async () => {
    const w = world();
    const view = await panel(w);
    w.answer(async () => {
      throw { status: 503 };
    });
    await ask(view, "When do we ship?");
    const el = contentOf(view);
    expect(textOf(el)).toContain("Couldn't answer.");
    expect(el.querySelector(".mindgraph-ask-header strong")?.textContent).toBe("When do we ship?");
    expect(buttons(el)).toContain("Try again");
  });

  test("still working after 10 seconds", async () => {
    vi.useFakeTimers();
    const w = world();
    const view = await panel(w);
    let release: (v: unknown) => void = () => {};
    w.answer(() => new Promise((r) => (release = r)));
    const input = askBox(view)!;
    input.value = "Slow question";
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter" }));
    await vi.advanceTimersByTimeAsync(10_001);
    expect(textOf(contentOf(view))).toContain("Still working…");
    release({ graph: { nodes: [] } });
    await vi.advanceTimersByTimeAsync(1);
    expect(textOf(contentOf(view))).toContain("No shared notes match.");
  });
});

// ---- S1, S2 settings ----------------------------------------------------------------

function settings(w: World) {
  const tab = new MindGraphSettingTab(w.app as never, w.plugin as never);
  tab.display();
  return (tab as unknown as { containerEl: HTMLElement }).containerEl;
}

describe("S1 Where it runs and S2 Folders", () => {
  test("empty: only the dropdown", () => {
    const w = world();
    w.plugin.settings.destination = null;
    w.plugin.configured = false;
    const el = settings(w);
    expect(el.querySelectorAll(".setting-item")).toHaveLength(1);
    expect(textOf(el)).toContain("Where MindGraph runs");
  });

  test.each<[string, Partial<{ signedIn: boolean; signIn: string; blockers: Blocker[] }>, string, string]>([
    ["signing in", { signedIn: false, signIn: "signing_in" }, "Signing in… Continue in your browser.", "Cancel"],
    ["sign-in didn't finish", { signedIn: false, signIn: "failed" }, "Sign-in didn't finish.", "Sign in"],
    ["signed out", { signedIn: false, blockers: ["signed_out"] }, "You're signed out of MindGraph.", "Sign in"],
    ["signed in", {}, "Signed in", "Sign out"],
  ])("Cloud: %s", (_name, s, text, action) => {
    const w = world();
    if (s.signedIn === false) {
      w.plugin.signedIn = false;
      w.plugin.configured = false;
    }
    if (s.signIn) w.plugin.signIn.kind = s.signIn;
    if (s.blockers) w.state({ blockers: s.blockers });
    const el = settings(w);
    expect(textOf(el)).toContain(text);
    expect(buttons(el)).toContain(action);
  });

  test("no shared folders yet", () => {
    const w = world();
    w.plugin.settings.folders = [];
    const el = settings(w);
    expect(textOf(el)).toContain("No shared folders yet.");
    expect(buttons(el)).toContain("Share folder…");
  });

  test("a folder partly read, then fully read", () => {
    const w = world();
    w.plugin.counts = { total: 212, read: 38 };
    expect(textOf(settings(w))).toContain("Search only · 38 of 212 read");
    w.plugin.counts = { total: 212, read: 212 };
    document.body.replaceChildren();
    expect(textOf(settings(w))).toContain("Search only · 212 notes");
  });

  test("a Full folder says Full", () => {
    const w = world();
    w.plugin.settings.folders = [{ path: "Projects", level: "full" }];
    w.plugin.counts = { total: 12, read: 12 };
    expect(textOf(settings(w))).toContain("Full · 12 notes");
  });

  test("a team organization can't share", () => {
    const w = world();
    w.state({ blockers: ["team_organization"] });
    const el = settings(w);
    expect(textOf(el)).toContain("Sharing is available in organizations with one member.");
    expect(buttons(el)).not.toContain("Share folder…");
  });

  test("organization unknown offers Try again", () => {
    const w = world();
    w.state({ blockers: ["organization_unknown"] });
    const el = settings(w);
    expect(textOf(el)).toContain("Couldn't check who else is in your organization.");
    click(el, "Try again");
    expect(w.plugin.calls).toContain("checkAll");
  });

  test("another device sends", () => {
    const w = world();
    w.plugin.sender = false;
    expect(textOf(settings(w))).toContain("This vault is shared from another device. This device only reads.");
  });

  test("Another server refuses a plain http address", () => {
    const w = world();
    w.plugin.settings.destination = "server";
    w.plugin.configured = false;
    const el = settings(w);
    const [url] = [...el.querySelectorAll("input")];
    url.value = "http://example.com";
    url.dispatchEvent(new Event("input"));
    click(el, "Connect");
    expect(textOf(el)).toContain("Use an https address and an API key.");
    expect(w.plugin.calls).not.toContain("setServerKey");
  });
});

// ---- S3, S6, S7 ----------------------------------------------------------------

describe("S3 Share", () => {
  const counted = () => new Promise((resolve) => setTimeout(resolve, 0));

  test("Search only on Cloud is free; the button names the count", async () => {
    const w = world();
    w.plugin.counts = { total: 212, read: 0 };
    const m = new ShareFolderModal(w.app as never, w.plugin as never, "Projects");
    m.open();
    const el = m.modalEl as HTMLElement;
    expect(textOf(el)).toContain("Counting notes…");
    await counted();
    expect(textOf(m.titleEl as HTMLElement)).toBe("Share Projects with MindGraph?");
    expect(textOf(el)).toContain("Free.");
    expect(textOf(el)).toContain("Includes subfolders added later.");
    expect(textOf(el)).not.toContain("newest notes");
    click(el, "Share 212 notes");
    expect(w.plugin.calls).toContain("share:Projects:search");
  });

  test("Full shows its cost from the estimator (D13) and shares at that level", async () => {
    const w = world();
    w.plugin.counts = { total: 212, read: 0 };
    const m = new ShareFolderModal(w.app as never, w.plugin as never, "Projects");
    m.open();
    await counted();
    const el = m.modalEl as HTMLElement;
    // 212 short notes: one page each, 2 credits a page.
    expect(textOf(el)).toContain("Search, plus people, decisions and conflicts.");
    expect(textOf(el)).toContain("Uses about 420 credits once; edits use more.");
    (el.querySelectorAll("input[type=radio]")[0] as HTMLInputElement).dispatchEvent(new Event("change"));
    click(el, "Share 212 notes");
    expect(w.plugin.calls).toContain("share:Projects:full");
  });

  test("over the cap starts with the newest notes", async () => {
    const w = world();
    w.plugin.counts = { total: 2500, read: 0 };
    const m = new ShareFolderModal(w.app as never, w.plugin as never, "Projects");
    m.open();
    await counted();
    expect(textOf(m.modalEl as HTMLElement)).toContain("Starts with the 2,000 newest notes.");
  });
});

describe("S6 Status", () => {
  const open = (w: World) => {
    const m = new StatusModal(w.app as never, w.plugin as never);
    m.open();
    return m;
  };

  test("nothing needs you", () => {
    const w = world();
    const m = open(w);
    expect(textOf(m.titleEl as HTMLElement)).toBe("MindGraph · up to date");
    expect(textOf(m.contentEl as HTMLElement)).toContain("Nothing needs you.");
  });

  test("blockers, failed notes and skipped secrets are listed with their fixes", () => {
    const w = world();
    w.state({
      status: { kind: "needs_you" },
      blockers: ["signed_out", "out_of_credits"],
      failed: { "Projects/Plan.md": "x" },
      skippedSecrets: 2,
    });
    const el = open(w).contentEl as HTMLElement;
    expect(textOf(el)).toContain("You're signed out of MindGraph.");
    expect(textOf(el)).toContain("MindGraph is out of credits.");
    expect(textOf(el)).toContain("MindGraph couldn't read 1 note.");
    expect(textOf(el)).toContain("Plan");
    expect(textOf(el)).toContain("MindGraph skipped 2 notes that look like they hold a password or key.");
    expect(buttons(el)).toEqual(expect.arrayContaining(["Sign in", "Add credits", "Try again"]));
  });

  test("a folder shared from another device waits here until confirmed", () => {
    const w = world();
    w.plugin.unconfirmed = [{ path: "Journal", level: "search" }];
    const m = open(w);
    expect(textOf(m.titleEl as HTMLElement)).toBe("MindGraph · needs you");
    const el = m.contentEl as HTMLElement;
    expect(textOf(el)).toContain("Journal was shared from another device.");
    click(el, "Share here too");
    expect(w.plugin.calls).toContain("confirm:Journal");
  });

  test("offline shows since when", () => {
    const w = world();
    w.state({ status: { kind: "offline", since: new Date(2026, 11, 16, 10, 42).getTime() } });
    expect(textOf(open(w).contentEl as HTMLElement)).toMatch(/Offline since 10:42/);
  });

  test("paused: Resume reading notes is the primary action", () => {
    const w = world();
    w.state({ status: { kind: "paused" } });
    w.paused(true);
    const el = open(w).contentEl as HTMLElement;
    const resume = [...el.querySelectorAll("button")].find((b) => b.textContent === "Resume reading notes")!;
    expect(resume.classList.contains("mod-cta")).toBe(true);
    resume.click();
    expect(w.plugin.calls).toContain("resume");
  });
});

describe("S7 Stop sharing", () => {
  const open = (w: World) => {
    const m = new StopSharingModal(w.app as never, w.plugin as never, "Projects");
    m.open();
    return m;
  };

  test("asks first, then removes and closes", async () => {
    const w = world();
    w.plugin.counts = { total: 212, read: 212 };
    const m = open(w);
    expect(textOf(m.titleEl as HTMLElement)).toBe("Stop sharing Projects?");
    expect(textOf(m.contentEl as HTMLElement)).toContain("MindGraph removes these 212 notes. Your notes stay in your vault.");
    w.plugin.stopSharing = async (p: string) => {
      w.plugin.calls.push(`stop:${p}`);
      w.plugin.counts = { total: 212, read: 0 };
    };
    click(m.contentEl as HTMLElement, "Stop sharing");
    await flush();
    expect(w.plugin.calls).toContain("stop:Projects");
    expect(document.body.contains(m.modalEl as HTMLElement)).toBe(false);
  });

  test("some notes left: says how many", async () => {
    const w = world();
    w.plugin.counts = { total: 5, read: 3 };
    const m = open(w);
    click(m.contentEl as HTMLElement, "Stop sharing");
    await flush();
    expect(textOf(m.contentEl as HTMLElement)).toContain("MindGraph still has 3 of these notes.");
  });

  test("offline: removes them when it's back", async () => {
    const w = world();
    w.plugin.counts = { total: 5, read: 0 };
    w.left(5);
    w.state({ status: { kind: "offline", since: 0 } });
    const m = open(w);
    click(m.contentEl as HTMLElement, "Stop sharing");
    await flush();
    expect(textOf(m.contentEl as HTMLElement)).toContain("Can't reach MindGraph. It removes these notes when it's back.");
  });
});

describe("S7 Remove vault and sign-out", () => {
  test("Remove vault asks first, stops sharing every folder and closes once nothing is left", async () => {
    const w = world();
    w.sent(["Projects/a.md", "Projects/b.md"]);
    const m = new RemoveVaultModal(w.app as never, w.plugin as never);
    m.open();
    expect(textOf(m.titleEl as HTMLElement)).toBe("Remove this vault from MindGraph?");
    expect(textOf(m.contentEl as HTMLElement)).toContain("MindGraph removes 2 notes from this vault. Your notes stay where they are.");
    click(m.contentEl as HTMLElement, "Remove vault");
    await flush();
    expect(w.plugin.calls).toContain("stopAll");
    expect(document.body.contains(m.modalEl as HTMLElement)).toBe(false);
  });

  test("Remove vault with removals still owed says how many", async () => {
    const w = world();
    w.left(3);
    const m = new RemoveVaultModal(w.app as never, w.plugin as never);
    m.open();
    click(m.contentEl as HTMLElement, "Remove vault");
    await flush();
    expect(textOf(m.contentEl as HTMLElement)).toContain("MindGraph still has 3 of these notes.");
  });

  test("signing out asks whether to remove the notes; Keep them there removes nothing", async () => {
    const w = world();
    const m = new SignOutModal(w.app as never, w.plugin as never);
    m.open();
    expect(textOf(m.titleEl as HTMLElement)).toBe("Remove shared notes from MindGraph Cloud?");
    click(m.contentEl as HTMLElement, "Keep them there");
    await flush();
    expect(w.plugin.calls).toContain("leave:false");
    expect(document.body.contains(m.modalEl as HTMLElement)).toBe(false);
  });

  test("Remove notes that can't all go yet keeps the dialog open with the choice", async () => {
    const w = world();
    w.plugin.leaves = false;
    const m = new SignOutModal(w.app as never, w.plugin as never);
    m.open();
    click(m.contentEl as HTMLElement, "Remove notes");
    await flush();
    expect(w.plugin.calls).toContain("leave:true");
    expect(textOf(m.contentEl as HTMLElement)).toContain("MindGraph still has some of these notes. Try again, or keep them there.");
  });
});

describe("after the B2 review", () => {
  test("a team organization: the panel sends nothing, Ask included (D16)", async () => {
    const w = world();
    w.plugin.gateOk = false;
    w.state({ blockers: ["team_organization"] });
    w.note("Projects/a.md", "Alpha");
    w.open("Projects/a.md");
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Sharing is available in organizations with one member.");
    expect(askBox(view)).toBeNull();
    expect(w.requests).toEqual([]);
  });

  test("before the organization check: nothing sent yet", async () => {
    const w = world();
    w.plugin.gateOk = false;
    w.note("Projects/a.md", "Alpha");
    w.open("Projects/a.md");
    await panel(w);
    expect(w.requests).toEqual([]);
  });

  test("a re-render keeps a half-typed question", async () => {
    const w = world();
    const view = await panel(w);
    const input = askBox(view)!;
    input.value = "When do we";
    input.dispatchEvent(new Event("input"));
    await view.render();
    expect(askBox(view)!.value).toBe("When do we");
  });

  test("a server address changed in synced settings asks to connect again", () => {
    const w = world();
    w.plugin.settings.destination = "server";
    w.plugin.settings.serverUrl = "https://elsewhere.example";
    w.plugin.hasKey = true;
    w.plugin.configured = false;
    w.plugin.serverMoved = () => true;
    const el = settings(w);
    expect(textOf(el)).toContain("The server address changed. Connect again to use it.");
    expect(buttons(el)).toContain("Connect");
  });
});

describe("S4 Related, Full (D8)", () => {
  const item = (uid: string, type = "Claim") => ({ uid, title: `${uid} title`, type, text: "" });
  const graph = (w: World) =>
    w.follow(async (_handles, relations) => {
      if (relations[0] === "CHUNK_OF") return [item("c1", "Chunk")];
      if (relations[0] === "EXTRACTED_FROM") return [item("own1"), item("own2", "Decision")];
      return [item("other1")];
    });

  test("conflicts first, related without this note's own items, and From this note behind a disclosure", async () => {
    const w = world();
    w.plugin.settings.folders = [{ path: "Projects", level: "full" }];
    w.note("Projects/a.md", "Acme budget is $40k", 1);
    w.full("Projects/a.md", 1, { documents: [{ uid: "doc1", state: "ready" }] });
    w.open("Projects/a.md");
    graph(w);
    w.nodes([
      { uid: "own1", label: "own1", node_type: "Claim", content: "mine" },
      { uid: "rel1", label: "Ana Ruiz", node_type: "Person", content: "CFO at Acme" },
    ] as never);
    const view = await panel(w);
    const text = textOf(contentOf(view));
    expect(w.followed[0]).toEqual(["CHUNK_OF", "doc1"]);
    expect(text).toContain("Conflicts");
    expect(text).toContain("other1 title");
    expect(text).toContain("Ana Ruiz");
    expect(text.indexOf("Conflicts")).toBeLessThan(text.indexOf("Related"));
    const summary = contentOf(view).querySelector("details summary");
    expect(summary?.textContent).toBe("From this note (2)");
    // own1 is listed under From this note, never as related.
    const related = [...contentOf(view).querySelectorAll("ul")][1];
    expect(textOf(related as HTMLElement)).not.toContain("own1");
  });

  test("couldn't read this note: the previous version stays and Try again reads it", async () => {
    const w = world();
    w.plugin.settings.folders = [{ path: "Projects", level: "full" }];
    w.note("Projects/a.md", "Text", 1);
    w.full("Projects/a.md", 1, { documents: [{ uid: "doc1", state: "ready" }], couldntRead: true });
    w.open("Projects/a.md");
    graph(w);
    w.nodes([]);
    const view = await panel(w);
    expect(textOf(contentOf(view))).toContain("Couldn't read this note.");
    click(contentOf(view), "Try again");
    expect(w.plugin.calls).toContain("retry:Projects/a.md");
  });

  test("a reading device finds the note's Document by its name", async () => {
    const w = world();
    w.plugin.settings.folders = [{ path: "Projects", level: "full" }];
    w.note("Projects/Acme call.md", "Text", 1);
    w.open("Projects/Acme call.md");
    w.vaultDocs([
      { uid: "old", title: "Acme call", source_uri: "obsidian://v1/n1", created_at: 1 },
      { uid: "new", title: "Acme call", source_uri: "obsidian://v1/n1", created_at: 2 },
      { uid: "x", title: "Other", source_uri: "obsidian://v1/n2", created_at: 3 },
    ]);
    graph(w);
    w.nodes([]);
    await panel(w);
    expect(w.followed[0]).toEqual(["CHUNK_OF", "new"]);
  });

  test("two notes with the same name: a reading device shows no From this note rather than the wrong one", async () => {
    const w = world();
    w.plugin.settings.folders = [{ path: "Projects", level: "full" }];
    w.note("Projects/Meeting.md", "Text", 1);
    w.open("Projects/Meeting.md");
    w.vaultDocs([
      { uid: "a", title: "Meeting", source_uri: "obsidian://v1/n1", created_at: 1 },
      { uid: "b", title: "Meeting", source_uri: "obsidian://v1/n2", created_at: 2 },
    ]);
    graph(w);
    w.nodes([]);
    const view = await panel(w);
    expect(w.followed).toEqual([]);
    expect(textOf(contentOf(view))).toContain("Nothing related yet.");
  });
});
