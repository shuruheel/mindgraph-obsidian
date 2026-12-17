/**
 * Screens (UX doc): S1–S2 settings, S3 share, S4 related, S5 ask, S6 status,
 * S7 stop sharing, plus Remove vault and sign-out. Copy is the UX copy deck.
 */

import {
  App,
  FuzzySuggestModal,
  ItemView,
  MarkdownView,
  Modal,
  PluginSettingTab,
  Setting,
  TFolder,
  debounce,
  type SettingDefinition,
  type SettingDefinitionItem,
  type WorkspaceLeaf,
} from "obsidian";
import type { RetrieveContextResponse } from "mindgraph";
import type MindGraphPlugin from "./main";
import { FIRST_SHARE_CAP, statusText } from "./engine";
import { validServerUrl } from "./destination";
import { fromThisNote, isRelatedItem, passageFor, text, type Item } from "./related";
import type { Destination } from "./destination";
import { eligibility, stripFrontmatter } from "./privacy";
import { cloudFullCredits, costLine, requestBytes } from "./estimate";
import { sourceUri } from "./sync";

export const VIEW_TYPE = "mindgraph-panel";

const ago = (ms: number): string => {
  const min = Math.round((Date.now() - ms) / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.round(min / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

const parentFolder = (path: string): string => (path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");


// ---- S4 related and S5 ask --------------------------------------------------

interface Row {
  title: string;
  source: string;
  /** Vault path to open, when the item came from a note. */
  path?: string;
  /** Text to look for in the note when opening it. */
  passage?: string;
  /** A graph item: opened at its source passage through provenance (D8). */
  uid?: string;
}

interface FullRows {
  conflicts: Row[];
  items: Row[];
  more: boolean;
}

const itemRow = (item: Item): Row => ({ title: item.title, source: item.type.replace(/_/g, " ").toLowerCase(), uid: item.uid });

export class MindGraphView extends ItemView {
  private cache = new Map<string, { rows: Row[]; full?: FullRows; at: number }>();
  /** A reading device's view of this vault's Documents, by destination (D8). */
  private vaultDocs = new Map<string, { at: number; docs: Promise<{ uid: string; title: string; source_uri: string; created_at: number }[]> }>();
  private askInput: HTMLInputElement | null = null;
  private question: string | null = null;
  private draft = "";
  private unsubscribe: (() => void) | null = null;
  private generation = 0;
  private scheduleRender = debounce(() => void this.render(), 500, true);

  constructor(leaf: WorkspaceLeaf, private plugin: MindGraphPlugin) {
    super(leaf);
  }
  getViewType(): string {
    return VIEW_TYPE;
  }
  getDisplayText(): string {
    return "MindGraph";
  }
  getIcon(): string {
    return "brain-circuit";
  }

  async onOpen(): Promise<void> {
    this.registerEvent(this.app.workspace.on("file-open", () => this.scheduleRender()));
    this.unsubscribe = this.plugin.subscribe(() => this.scheduleRender());
    await this.render();
  }

  async onClose(): Promise<void> {
    this.unsubscribe?.();
  }

  focusAsk(): void {
    this.askInput?.focus();
  }

  private shell(): { body: HTMLElement; foot: HTMLElement } {
    const root = this.contentEl;
    root.empty();
    root.addClass("mindgraph-panel");
    const body = root.createDiv({ cls: "mindgraph-body" });
    const foot = root.createDiv({ cls: "mindgraph-foot" });
    return { body, foot };
  }

  private askBox(foot: HTMLElement, placeholder: string): void {
    const hadFocus = !!this.askInput && this.askInput.ownerDocument.activeElement === this.askInput;
    const input = foot.createEl("input", { type: "text", placeholder, cls: "mindgraph-ask" });
    // A re-render (an edit, the engine's progress) keeps what was being typed.
    input.value = this.draft;
    input.addEventListener("input", () => (this.draft = input.value));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && input.value.trim()) {
        this.question = input.value.trim();
        this.draft = "";
        void this.render();
      }
    });
    this.askInput = input;
    if (hadFocus) input.focus();
  }

  async render(): Promise<void> {
    const gen = ++this.generation;
    const { body, foot } = this.shell();
    const plugin = this.plugin;
    const dest = plugin.destination();
    if (!dest) {
      body.createEl("p", { text: "MindGraph isn't set up." });
      body.createEl("button", { text: "Set up MindGraph", cls: "mod-cta" }).addEventListener("click", () => plugin.openSettings());
      return;
    }
    const active = this.app.workspace.getActiveFile();
    const file = active && active.extension === "md" ? active : null;
    // D8: the panel calls MindGraph only for a note that is itself eligible.
    // Test 4: asking from an ineligible note sends nothing either, so the Ask
    // box is offered only with no note open or an eligible one.
    const raw = file ? await this.app.vault.cachedRead(file) : "";
    if (gen !== this.generation) return;
    const check = file ? eligibility({ path: file.path, title: file.basename, text: raw }, plugin.rules()) : null;
    // D16: nothing is sent, query included, until the one-person check passes.
    const blockers = plugin.engine.snapshot().blockers;
    if (!plugin.engine.canQuery(dest.key)) {
      if (blockers.includes("team_organization")) {
        body.createEl("p", { text: "Sharing is available in organizations with one member." });
      } else if (blockers.includes("organization_unknown")) {
        body.createEl("p", { text: "Couldn't check who else is in your organization." });
        body.createEl("button", { text: "Try again" }).addEventListener("click", () => void plugin.engine.checkAll());
      }
      return;
    }
    const canAsk = !check || check.ok;
    if (this.question && canAsk) {
      await this.renderAsk(body, foot, gen);
      return;
    }
    this.question = null;
    if (canAsk) this.askBox(foot, "Ask about your notes…");
    if (!file || !check) {
      body.createEl("p", { text: "Nothing related yet." });
      return;
    }
    if (!check.ok) {
      if (check.reason === "secret") {
        body.createEl("p", { text: "This note looks like it holds a password or key, so MindGraph skips it." });
      } else if (check.reason === "private") {
        body.createEl("p", { text: "This note is private." });
        body.createEl("button", { text: "Share this note" }).addEventListener("click", () => {
          void this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
            delete fm.mindgraph;
          });
        });
      } else if (check.reason === "not_shared") {
        body.createEl("p", { text: "This folder isn't shared." });
        body.createEl("button", { text: "Share this folder…" }).addEventListener("click", () => {
          new ShareFolderModal(this.app, plugin, parentFolder(file.path)).open();
        });
      } else {
        body.createEl("p", { text: "Nothing related yet." });
      }
      return;
    }

    body.createDiv({ cls: "mindgraph-title", text: "MindGraph" });
    const record = plugin.engine.record(file.path);
    const full = check.folder.level === "full";
    if (full && record?.couldntRead) {
      // The note keeps its previous version (D6); Try again reads it at once.
      body.createDiv({ cls: "mindgraph-status-line", text: "Couldn't read this note." });
      body.createEl("button", { text: "Try again" }).addEventListener("click", () => plugin.engine.retryRead(file.path));
    } else {
      const reading = full && record?.documents?.some((v) => v.state === "reading");
      const line = !record
        ? "Waiting to be read"
        : record.mtime !== file.stat.mtime
          ? "Edited since last read"
          : reading
            ? "Reading this note…"
            : `Last read ${ago(record.readAt)}`;
      body.createDiv({ cls: "mindgraph-status-line", text: line });
    }

    const key = `${dest.key}|${file.path}|${file.stat.mtime}`;
    let rows: Row[];
    let fullRows: FullRows | undefined;
    let staleAt: number | null = null;
    try {
      const cached = this.cache.get(key);
      if (cached) {
        rows = cached.rows;
        fullRows = cached.full;
      } else {
        const query = `${file.basename}\n${stripFrontmatter(raw).slice(0, 2000)}`;
        const doc = full ? await this.documentFor(dest, file.path, file.basename) : undefined;
        const [res, taken] = await Promise.all([
          dest.related(query, { nodeLimit: 12, chunkLimit: 6 }),
          // A failure here costs only this section, never Related.
          doc ? fromThisNote(dest.graph, doc).catch(() => undefined) : Promise.resolve(undefined),
        ]);
        rows = this.rowsFrom(res, file.path);
        if (taken) {
          // Related leaves out what this note itself said (D8).
          const own = new Set(taken.items.map((i) => i.uid));
          rows = rows.filter((r) => !r.uid || !own.has(r.uid));
          fullRows = { conflicts: taken.conflicts.map(itemRow), items: taken.items.map(itemRow), more: taken.more };
        }
        this.cache.set(key, { rows, full: fullRows, at: Date.now() });
      }
    } catch {
      const prior = [...this.cache.entries()].filter(([k]) => k.startsWith(`${dest.key}|${file.path}|`)).pop();
      if (!prior) {
        if (gen !== this.generation) return;
        body.createEl("p", { text: "Couldn't load related notes." });
        body.createEl("button", { text: "Try again" }).addEventListener("click", () => void this.render());
        return;
      }
      rows = prior[1].rows;
      fullRows = prior[1].full;
      staleAt = prior[1].at;
    }
    if (gen !== this.generation) return;
    if (staleAt !== null) body.createEl("p", { cls: "mindgraph-muted", text: `Can't reach MindGraph. Showing results from ${ago(staleAt)}.` });
    if (fullRows && fullRows.conflicts.length > 0) {
      body.createEl("h6", { text: "Conflicts" });
      this.list(body, fullRows.conflicts);
    }
    if (rows.length > 0) {
      body.createEl("h6", { text: "Related" });
      this.list(body, rows);
    } else if (!fullRows || fullRows.conflicts.length === 0) {
      body.createEl("p", { text: "Nothing related yet." });
    }
    if (fullRows && fullRows.items.length > 0) {
      const details = body.createEl("details", { cls: "mindgraph-from-note" });
      details.createEl("summary", { text: `From this note (${fullRows.items.length}${fullRows.more ? "+" : ""})` });
      this.list(details, fullRows.items);
      if (fullRows.more) details.createEl("p", { cls: "mindgraph-muted", text: "+ more" });
    }
  }

  /** The note's Document: the sending device's manifest, else this vault's
   * Documents by title (the Document title is the note name, D6). */
  private async documentFor(dest: Destination, path: string, title: string): Promise<string | undefined> {
    const record = this.plugin.engine.record(path);
    const own = record?.documents?.find((v) => v.state === "ready") ?? record?.documents?.[0];
    if (own) return own.uid;
    const vaultId = this.plugin.settings.vaultId;
    if (!vaultId) return undefined;
    let entry = this.vaultDocs.get(dest.key);
    if (!entry || Date.now() - entry.at > VAULT_DOCS_TTL_MS) {
      entry = { at: Date.now(), docs: dest.listDocuments(sourceUri(vaultId, "")) };
      this.vaultDocs.set(dest.key, entry);
      entry.docs.catch(() => this.vaultDocs.delete(dest.key));
    }
    const named = (await entry.docs).filter((d) => d.title === title).sort((a, b) => b.created_at - a.created_at);
    // Two notes with this name (in different folders) can't be told apart
    // here: show nothing rather than the wrong note's items.
    if (new Set(named.map((d) => d.source_uri)).size !== 1) return undefined;
    return named[0].uid;
  }

  /** Open a graph item at its source passage (D8): the first source in a note
   * this vault knows, found by the quote; else the note opens at the top. */
  private async openItem(uid: string): Promise<void> {
    const dest = this.plugin.destination();
    if (!dest) return;
    let sources;
    try {
      sources = await dest.provenance(uid);
    } catch {
      return;
    }
    const at = passageFor(sources, (doc, title) =>
      this.plugin.engine.pathForDocument(doc) ?? this.app.metadataCache.getFirstLinkpathDest(title, "")?.path,
    );
    if (at) await openAtPassage(this.app, at.path, at.quote);
  }

  private async renderAsk(body: HTMLElement, foot: HTMLElement, gen: number): Promise<void> {
    const question = this.question!;
    const header = body.createDiv({ cls: "mindgraph-ask-header" });
    header.createEl("strong", { text: question });
    header.createEl("button", { text: "Back" }).addEventListener("click", () => {
      this.question = null;
      void this.render();
    });
    this.askBox(foot, "Ask a follow-up…");
    const slow = window.setTimeout(() => {
      if (gen === this.generation) body.createEl("p", { cls: "mindgraph-muted", text: "Still working…" });
    }, 10_000);
    try {
      // D9: only the typed question is sent; passages, no written answer in v1.
      const dest = this.plugin.destination()!;
      const key = `${dest.key}|ask|${question}`;
      let rows = this.cache.get(key)?.rows;
      if (!rows) {
        const res = await dest.related(question, { nodeLimit: 10, chunkLimit: 8 });
        rows = this.rowsFrom(res, null);
        this.cache.set(key, { rows, at: Date.now() });
      }
      if (gen !== this.generation) return;
      if (rows.length === 0) body.createEl("p", { text: "No shared notes match." });
      else this.list(body, rows);
    } catch {
      if (gen !== this.generation) return;
      body.createEl("p", { text: "Couldn't answer." });
      body.createEl("button", { text: "Try again" }).addEventListener("click", () => void this.render());
    } finally {
      window.clearTimeout(slow);
    }
  }

  /** Result rows: memories map back to their note; items from this note, Spaces and items with no text are dropped. */
  private rowsFrom(res: RetrieveContextResponse, currentPath: string | null): Row[] {
    const rows: Row[] = [];
    const seen = new Set<string>();
    for (const node of res.graph?.nodes ?? []) {
      if (!isRelatedItem(node)) continue;
      const uid = text(node, "uid");
      const label = text(node, "label");
      const content = text(node, "content") || text(node, "summary");
      const path = (uid && this.plugin.engine.pathForNode(uid)) || this.pathForLabel(label);
      if (path && path === currentPath) continue;
      const key = path ?? uid;
      if (seen.has(key)) continue;
      seen.add(key);
      const type = text(node, "node_type");
      rows.push({
        title: path ? this.noteName(path) : label,
        source: path ? (label.includes(" · ") ? label.slice(label.indexOf(" · ") + 3) : "note") : type.replace(/_/g, " ").toLowerCase(),
        path,
        passage: content,
        uid: path ? undefined : uid || undefined,
      });
    }
    for (const chunk of res.chunks ?? []) {
      if (!chunk.document_title) continue;
      rows.push({ title: chunk.document_title, source: "passage", passage: chunk.content });
    }
    return rows;
  }

  /** On a reading device there is no manifest: the label starts with the note's name. */
  private pathForLabel(label: string): string | undefined {
    const name = label.split(" · ")[0];
    if (!name) return undefined;
    return this.app.metadataCache.getFirstLinkpathDest(name, "")?.path;
  }

  private noteName(path: string): string {
    return path.split("/").pop()!.replace(/\.md$/i, "");
  }

  private list(parent: HTMLElement, rows: Row[]): void {
    const ul = parent.createEl("ul", { cls: "mindgraph-rows" });
    for (const row of rows) {
      const li = ul.createEl("li");
      const a = li.createEl("a", { text: row.title });
      li.createSpan({ cls: "mindgraph-source", text: row.source });
      if (row.passage) li.createDiv({ cls: "mindgraph-passage", text: row.passage.slice(0, 280) });
      if (row.path) a.addEventListener("click", () => void openAtPassage(this.app, row.path!, row.passage));
      else if (row.uid) a.addEventListener("click", () => void this.openItem(row.uid!));
    }
  }
}

/** Open a note at the passage when its text is still there, else at the top. */
async function openAtPassage(app: App, path: string, passage?: string): Promise<void> {
  const file = app.vault.getFileByPath(path);
  if (!file) return;
  const leaf = app.workspace.getLeaf(false);
  await leaf.openFile(file);
  if (!passage) return;
  const view = leaf.view instanceof MarkdownView ? leaf.view : null;
  if (!view) return;
  const content = view.editor.getValue();
  const needle = passage.trim().split("\n")[0].slice(0, 80);
  const at = needle ? content.indexOf(needle) : -1;
  if (at < 0) return;
  const pos = view.editor.offsetToPos(at);
  view.editor.setCursor(pos);
  view.editor.scrollIntoView({ from: pos, to: pos }, true);
}

// ---- S1–S2 settings ----------------------------------------------------------

export class MindGraphSettingTab extends PluginSettingTab {
  private unsubscribe: (() => void) | null = null;
  /** What is being typed for Another server, kept across re-renders. */
  private form = { url: "", key: "", status: "" };

  constructor(app: App, private plugin: MindGraphPlugin) {
    super(app, plugin);
  }

  hide(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** S1 and S2 (UX doc) as declarative settings, so they appear in Obsidian's settings search. */
  getSettingDefinitions(): SettingDefinitionItem[] {
    if (!this.unsubscribe) this.unsubscribe = this.plugin.subscribe(() => this.update());
    const plugin = this.plugin;
    const where = plugin.settings.destination;
    const connection: SettingDefinition[] = [
      {
        name: "Where MindGraph runs",
        render: (s) =>
          void s.addDropdown((dropdown) =>
            dropdown
              .addOption("", "")
              .addOption("cloud", "MindGraph Cloud")
              .addOption("server", "Another server")
              .setValue(where ?? "")
              .setDisabled(where !== null && (plugin.isSignedIn() || plugin.hasServerKey()))
              .onChange(async (value) => {
                plugin.settings.destination = (value || null) as typeof where;
                await plugin.saveSettings();
                this.update();
              }),
          ),
      },
    ];
    if (where === "cloud") connection.push(this.cloud());
    if (where === "server") connection.push(...this.server());
    const items: SettingDefinitionItem[] = [{ type: "group", items: connection }];
    if (!plugin.destination()) return items;

    const blockers = plugin.engine.snapshot().blockers;
    const canShare = !blockers.includes("team_organization") && !blockers.includes("organization_unknown");
    const folders: SettingDefinition[] = [];
    if (blockers.includes("team_organization")) {
      folders.push({ id: "team", name: "", desc: "Sharing is available in organizations with one member." });
    } else if (blockers.includes("organization_unknown")) {
      folders.push({
        id: "unknown",
        name: "",
        desc: "Couldn't check who else is in your organization.",
        render: (s) => void s.addButton((b) => b.setButtonText("Try again").onClick(() => void plugin.engine.checkAll())),
      });
    }
    for (const folder of plugin.settings.folders) {
      const total = plugin.notesIn(folder.path).length;
      const read = plugin.readIn(folder.path);
      folders.push({
        id: `folder:${folder.path}`,
        name: folder.path || "/",
        desc: `${folder.level === "full" ? "Full" : "Search only"} · ${read === total ? `${total} notes` : `${read} of ${total} read`}`,
        render: (s) =>
          void s.addExtraButton((b) =>
            b.setIcon("x").setTooltip("Stop sharing…").onClick(() => new StopSharingModal(this.app, plugin, folder.path).open()),
          ),
      });
    }
    items.push({
      type: "list",
      heading: "Shared folders",
      emptyState: "No shared folders yet.",
      addItem: canShare
        ? {
            name: "Share folder…",
            action: () =>
              new FolderSuggestModal(this.app, (folder) => new ShareFolderModal(this.app, plugin, folder.path).open()).open(),
          }
        : undefined,
      items: folders,
    });
    const vault: SettingDefinition[] = [];
    if (!plugin.isSender() && plugin.settings.vaultId) {
      vault.push({ id: "other-device", name: "", desc: "This vault is shared from another device. This device only reads." });
    }
    if (plugin.settings.folders.length > 0 || plugin.engine.sentPaths().length > 0) {
      vault.push({
        name: "Remove this vault from MindGraph",
        render: (s) =>
          void s.addButton((b) => b.setButtonText("Remove vault…").setDestructive().onClick(() => new RemoveVaultModal(this.app, plugin).open())),
      });
    }
    if (vault.length > 0) items.push({ type: "group", items: vault });
    return items;
  }

  private cloud(): SettingDefinition {
    const plugin = this.plugin;
    const state = plugin.signIn.kind;
    if (plugin.isSignedIn()) {
      return {
        name: "MindGraph Cloud",
        desc: "Signed in",
        render: (s) => void s.addButton((b) => b.setButtonText("Sign out").onClick(() => new SignOutModal(this.app, plugin).open())),
      };
    }
    if (state === "signing_in") {
      return {
        name: "MindGraph Cloud",
        desc: "Signing in… Continue in your browser.",
        render: (s) => void s.addButton((b) => b.setButtonText("Cancel").onClick(() => plugin.cancelSignIn())),
      };
    }
    const desc = state === "failed" ? "Sign-in didn't finish." : plugin.engine.snapshot().blockers.includes("signed_out") ? "You're signed out of MindGraph." : "";
    return {
      name: "MindGraph Cloud",
      desc,
      render: (s) => void s.addButton((b) => b.setButtonText("Sign in").setCta().onClick(() => void plugin.signInToCloud())),
    };
  }

  private server(): SettingDefinition[] {
    const plugin = this.plugin;
    if (plugin.hasServerKey() && plugin.settings.serverUrl && !plugin.serverMoved()) {
      return [
        {
          name: "Server",
          desc: plugin.settings.serverUrl,
          render: (s) => void s.addButton((b) => b.setButtonText("Sign out").onClick(() => new SignOutModal(this.app, plugin).open())),
        },
      ];
    }
    const form = this.form;
    if (!form.url) form.url = plugin.settings.serverUrl;
    const rows: SettingDefinition[] = [];
    if (plugin.serverMoved()) rows.push({ id: "moved", name: "", desc: "The server address changed. Connect again to use it." });
    rows.push(
      {
        name: "Server URL",
        render: (s) => void s.addText((t) => t.setPlaceholder("https://").setValue(form.url).onChange((v) => (form.url = v))),
      },
      {
        name: "API key",
        render: (s) =>
          void s.addText((t) => {
            t.inputEl.type = "password";
            t.setValue(form.key).onChange((v) => (form.key = v));
          }),
      },
      {
        id: "connect",
        name: "",
        desc: form.status,
        render: (s) =>
          void s.addButton((b) =>
            b
              .setButtonText("Connect")
              .setCta()
              .onClick(async () => {
                const valid = validServerUrl(form.url);
                if (!valid || !form.key.trim()) {
                  form.status = "Use an https address and an API key.";
                  s.setDesc(form.status);
                  return;
                }
                plugin.settings.serverUrl = valid;
                plugin.setServerKey(form.key, valid);
                this.form = { url: "", key: "", status: "" };
                plugin.ensureVaultIdentity();
                await plugin.saveSettings();
                await plugin.engine.checkAll();
                this.update();
              }),
          ),
      },
    );
    return rows;
  }
}

class FolderSuggestModal extends FuzzySuggestModal<TFolder> {
  constructor(app: App, private choose: (folder: TFolder) => void) {
    super(app);
    this.setPlaceholder("Choose a folder to share");
  }
  getItems(): TFolder[] {
    const configDir = this.app.vault.configDir;
    // Folders only: choosing what to share never lists the notes in them.
    return this.app.vault.getAllFolders(true).filter((f) => !f.path.startsWith(configDir));
  }
  getItemText(folder: TFolder): string {
    return folder.path || "/";
  }
  onChooseItem(folder: TFolder): void {
    this.choose(folder);
  }
}

// ---- S3 share, S7 stop, remove vault, sign-out -----------------------------------

export class ShareFolderModal extends Modal {
  private level: "full" | "search" = "search";
  constructor(app: App, private plugin: MindGraphPlugin, private folder: string) {
    super(app);
  }
  onOpen(): void {
    this.setTitle(`Share ${this.folder || "your whole vault"} with MindGraph?`);
    this.contentEl.createEl("p", { cls: "mindgraph-muted", text: "Counting notes…" });
    void this.count();
  }

  /** Eligible notes and what reading them with Full costs (D13), as the sync would send them. */
  private async count(): Promise<void> {
    const plugin = this.plugin;
    const base = plugin.rules();
    const rules = { ...base, folders: [...base.folders.filter((f) => f.path !== this.folder), { path: this.folder, level: "full" as const }] };
    const spaceUid = plugin.destination()?.spaceUid ?? "";
    const sizes: number[] = [];
    try {
      for (const file of plugin.notesIn(this.folder)) {
        const text = await this.app.vault.cachedRead(file);
        if (!eligibility({ path: file.path, title: file.basename, text }, rules).ok) continue;
        const body = stripFrontmatter(text);
        if (!body.trim()) continue;
        // The note id is not handed out yet: a placeholder of the same length.
        sizes.push(requestBytes({ content: body, title: file.basename, source_uri: sourceUri(plugin.settings.vaultId ?? NOTE_ID, NOTE_ID), space_uid: spaceUid }));
      }
    } catch {
      this.contentEl.empty();
      this.contentEl.createEl("p", { text: "Couldn't count the notes in this folder." });
      new Setting(this.contentEl).addButton((b) =>
        b.setButtonText("Try again").onClick(() => {
          this.contentEl.empty();
          this.onOpen();
        }),
      );
      return;
    }
    this.render(sizes);
  }

  private render(sizes: number[]): void {
    const plugin = this.plugin;
    const el = this.contentEl;
    el.empty();
    const where = plugin.settings.destination === "cloud" ? "cloud" : "server";
    const credits = cloudFullCredits(sizes);
    const option = (level: "full" | "search", name: string, what: string) => {
      const row = el.createEl("label", { cls: "mindgraph-option" });
      const radio = row.createEl("input", { type: "radio" });
      radio.name = "mindgraph-level";
      radio.checked = this.level === level;
      radio.addEventListener("change", () => (this.level = level));
      row.createEl("strong", { text: ` ${name}` });
      row.createDiv({ text: what });
      const cost = costLine(where, level, credits);
      if (cost) row.createDiv({ cls: "mindgraph-muted", text: cost });
    };
    option("full", "Full", "Search, plus people, decisions and conflicts.");
    option("search", "Search only", "Finds notes by meaning.");
    el.createEl("p", { cls: "mindgraph-muted", text: "Includes subfolders added later." });
    if (sizes.length > FIRST_SHARE_CAP) el.createEl("p", { text: `Starts with the ${FIRST_SHARE_CAP.toLocaleString()} newest notes.` });
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(`Share ${sizes.length.toLocaleString()} notes`)
          .setCta()
          .onClick(() => {
            this.close();
            void plugin.shareFolder(this.folder, this.level);
          }),
      );
  }
  onClose(): void {
    this.contentEl.empty();
  }
}

/** How long a reading device trusts its list of this vault's Documents. */
const VAULT_DOCS_TTL_MS = 5 * 60_000;

/** A placeholder note id the length of a real one (a UUID). */
const NOTE_ID = "00000000-0000-0000-0000-000000000000";

export class StopSharingModal extends Modal {
  constructor(app: App, private plugin: MindGraphPlugin, private folder: string) {
    super(app);
  }
  onOpen(): void {
    const n = this.plugin.readIn(this.folder);
    this.setTitle(`Stop sharing ${this.folder || "your whole vault"}?`);
    const el = this.contentEl;
    el.createEl("p", { text: `MindGraph removes these ${n.toLocaleString()} notes. Your notes stay in your vault.` });
    const status = el.createEl("p", { cls: "mindgraph-muted" });
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText("Stop sharing")
          .setDestructive()
          .onClick(async () => {
            status.setText(`Removing ${n.toLocaleString()} notes from MindGraph…`);
            await this.plugin.stopSharing(this.folder);
            const left = this.plugin.readIn(this.folder) + this.plugin.engine.pendingCount();
            if (left === 0) this.close();
            else if (this.plugin.engine.snapshot().status.kind === "offline") {
              status.setText("Can't reach MindGraph. It removes these notes when it's back.");
            } else status.setText(`MindGraph still has ${left} of these notes.`);
          }),
      );
  }
  onClose(): void {
    this.contentEl.empty();
  }
}

export class RemoveVaultModal extends Modal {
  constructor(app: App, private plugin: MindGraphPlugin) {
    super(app);
  }
  onOpen(): void {
    const n = this.plugin.engine.sentPaths().length;
    this.setTitle("Remove this vault from MindGraph?");
    const el = this.contentEl;
    el.createEl("p", { text: `MindGraph removes ${n.toLocaleString()} notes from this vault. Your notes stay where they are.` });
    const status = el.createEl("p", { cls: "mindgraph-muted" });
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText("Remove vault")
          .setDestructive()
          .onClick(async () => {
            await this.plugin.stopSharingAll();
            const left = this.plugin.engine.sentPaths().length + this.plugin.engine.pendingCount();
            if (left === 0) this.close();
            else status.setText(`MindGraph still has ${left} of these notes.`);
          }),
      );
  }
  onClose(): void {
    this.contentEl.empty();
  }
}

export class SignOutModal extends Modal {
  constructor(app: App, private plugin: MindGraphPlugin) {
    super(app);
  }
  onOpen(): void {
    const where = this.plugin.settings.destination === "cloud" ? "MindGraph Cloud" : this.plugin.settings.serverUrl;
    this.setTitle(`Remove shared notes from ${where}?`);
    const status = this.contentEl.createEl("p", { cls: "mindgraph-muted" });
    new Setting(this.contentEl)
      .addButton((b) =>
        b.setButtonText("Keep them there").onClick(async () => {
          await this.plugin.leaveDestination(false);
          this.close();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText("Remove notes")
          .setDestructive()
          .onClick(async () => {
            status.setText("Removing notes from MindGraph…");
            if (await this.plugin.leaveDestination(true)) this.close();
            else status.setText("MindGraph still has some of these notes. Try again, or keep them there.");
          }),
      );
  }
  onClose(): void {
    this.contentEl.empty();
  }
}

// ---- S6 status ---------------------------------------------------------------

export class StatusModal extends Modal {
  constructor(app: App, private plugin: MindGraphPlugin) {
    super(app);
  }
  onOpen(): void {
    const plugin = this.plugin;
    const state = plugin.engine.snapshot();
    this.setTitle(statusText(plugin.status()));
    const el = this.contentEl;
    if (state.status.kind === "offline") el.createEl("p", { text: `Offline since ${new Date(state.status.since).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` });

    const needs: [string, string | null, () => void][] = [];
    for (const b of state.blockers) {
      if (b === "signed_out") needs.push(["You're signed out of MindGraph.", "Sign in", () => void plugin.signInToCloud()]);
      if (b === "out_of_credits") needs.push(["MindGraph is out of credits.", "Add credits", () => window.open("https://mindgraph.cloud/dashboard/billing")]);
      if (b === "team_organization") needs.push(["Sharing is available in organizations with one member.", null, () => {}]);
      if (b === "organization_unknown") needs.push(["Couldn't check who else is in your organization.", "Try again", () => void plugin.engine.checkAll()]);
      if (b === "other_sender") needs.push(["This vault is shared from another device. This device only reads.", null, () => {}]);
    }
    for (const folder of plugin.unconfirmedFolders()) {
      needs.push([`${folder.path} was shared from another device.`, "Share here too", () => void plugin.confirmFolder(folder.path)]);
    }
    const failed = Object.keys(state.failed);
    if (failed.length > 0) {
      needs.push([`MindGraph couldn't read ${failed.length} ${failed.length === 1 ? "note" : "notes"}.`, "Try again", () => void plugin.engine.checkAll()]);
    }
    if (needs.length === 0) el.createEl("p", { text: "Nothing needs you." });
    else {
      el.createEl("h6", { text: "Needs you" });
      for (const [message, action, run] of needs) {
        const s = new Setting(el).setDesc(message);
        if (action) s.addButton((b) => b.setButtonText(action).onClick(() => {
          this.close();
          run();
        }));
      }
      if (failed.length > 0) el.createEl("p", { cls: "mindgraph-muted", text: failed.map((p) => p.split("/").pop()!.replace(/\.md$/i, "")).slice(0, 5).join(" · ") });
    }
    if ((state.mergedAway ?? 0) > 0) {
      el.createEl("p", {
        cls: "mindgraph-muted",
        text: `MindGraph merged ${state.mergedAway} removed ${state.mergedAway === 1 ? "item" : "items"} into others. Remove ${state.mergedAway === 1 ? "it" : "them"} in MindGraph.`,
      });
    }
    if (state.skippedSecrets > 0) {
      el.createEl("p", { cls: "mindgraph-muted", text: `MindGraph skipped ${state.skippedSecrets} notes that look like they hold a password or key.` });
    }
    const paused = plugin.engine.isPaused();
    new Setting(el)
      .addButton((b) =>
        b.setButtonText("Check all notes").onClick(() => {
          this.close();
          void plugin.engine.checkAll();
        }),
      )
      .addButton((b) =>
        b
          .setButtonText(paused ? "Resume reading notes" : "Pause reading notes")
          .setCta()
          .onClick(() => {
            this.close();
            if (paused) plugin.engine.resume();
            else plugin.engine.pause();
          }),
      );
  }
  onClose(): void {
    this.contentEl.empty();
  }
}
