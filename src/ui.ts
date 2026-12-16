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
  type WorkspaceLeaf,
} from "obsidian";
import type { RetrieveContextResponse } from "mindgraph";
import type MindGraphPlugin from "./main";
import { FIRST_SHARE_CAP, statusText } from "./engine";
import { validServerUrl } from "./destination";
import { isRelatedItem, text } from "./related";
import { eligibility, stripFrontmatter } from "./privacy";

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
}

export class MindGraphView extends ItemView {
  private cache = new Map<string, { rows: Row[]; at: number }>();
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
          void this.app.fileManager.processFrontMatter(file, (fm) => {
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

    body.createEl("div", { cls: "mindgraph-title", text: "MindGraph" });
    const record = plugin.engine.record(file.path);
    const line =
      !record ? "Waiting to be read" : record.mtime !== file.stat.mtime ? "Edited since last read" : `Last read ${ago(record.readAt)}`;
    body.createEl("div", { cls: "mindgraph-status-line", text: line });

    const key = `${dest.key}|${file.path}|${file.stat.mtime}`;
    let rows: Row[];
    let staleAt: number | null = null;
    try {
      const cached = this.cache.get(key);
      if (cached) rows = cached.rows;
      else {
        const query = `${file.basename}\n${stripFrontmatter(raw).slice(0, 2000)}`;
        const res = await dest.related(query, { nodeLimit: 12, chunkLimit: 6 });
        rows = this.rowsFrom(res, file.path);
        this.cache.set(key, { rows, at: Date.now() });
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
      staleAt = prior[1].at;
    }
    if (gen !== this.generation) return;
    if (staleAt !== null) body.createEl("p", { cls: "mindgraph-muted", text: `Can't reach MindGraph. Showing results from ${ago(staleAt)}.` });
    if (rows.length === 0) {
      body.createEl("p", { text: "Nothing related yet." });
      return;
    }
    body.createEl("h6", { text: "Related" });
    this.list(body, rows);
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

  constructor(app: App, private plugin: MindGraphPlugin) {
    super(app, plugin);
  }

  hide(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  display(): void {
    if (!this.unsubscribe) this.unsubscribe = this.plugin.subscribe(() => this.display());
    const { containerEl } = this;
    const plugin = this.plugin;
    containerEl.empty();
    const where = plugin.settings.destination;

    new Setting(containerEl).setName("Where MindGraph runs").addDropdown((dropdown) =>
      dropdown
        .addOption("", "")
        .addOption("cloud", "MindGraph Cloud")
        .addOption("server", "Another server")
        .setValue(where ?? "")
        .setDisabled(where !== null && (plugin.isSignedIn() || plugin.hasServerKey()))
        .onChange(async (value) => {
          plugin.settings.destination = (value || null) as typeof where;
          await plugin.saveSettings();
        }),
    );

    if (where === "cloud") this.cloud(containerEl);
    if (where === "server") this.server(containerEl);
    if (!plugin.destination()) return;

    const blockers = plugin.engine.snapshot().blockers;
    const heading = new Setting(containerEl).setName("Shared folders").setHeading();
    if (blockers.includes("team_organization")) {
      containerEl.createEl("p", { text: "Sharing is available in organizations with one member." });
    } else if (blockers.includes("organization_unknown")) {
      new Setting(containerEl)
        .setDesc("Couldn't check who else is in your organization.")
        .addButton((b) => b.setButtonText("Try again").onClick(() => void plugin.engine.checkAll()));
    } else {
      heading.addButton((b) =>
        b.setButtonText("Share folder…").onClick(() =>
          new FolderSuggestModal(this.app, (folder) => new ShareFolderModal(this.app, plugin, folder.path).open()).open(),
        ),
      );
    }
    if (plugin.settings.folders.length === 0) {
      containerEl.createEl("p", { text: "No shared folders yet." });
    }
    for (const folder of plugin.settings.folders) {
      const total = plugin.notesIn(folder.path).length;
      const read = plugin.readIn(folder.path);
      new Setting(containerEl)
        .setName(folder.path || "/")
        .setDesc(`Search only · ${read === total ? `${total} notes` : `${read} of ${total} read`}`)
        .addExtraButton((b) =>
          b.setIcon("x").setTooltip("Stop sharing…").onClick(() => new StopSharingModal(this.app, plugin, folder.path).open()),
        );
    }
    if (!plugin.isSender() && plugin.settings.vaultId) {
      containerEl.createEl("p", { text: "This vault is shared from another device. This device only reads." });
    }
    if (plugin.settings.folders.length > 0 || plugin.engine.sentPaths().length > 0) {
      new Setting(containerEl)
        .setName("Remove this vault from MindGraph")
        .addButton((b) => b.setButtonText("Remove vault…").setWarning().onClick(() => new RemoveVaultModal(this.app, plugin).open()));
    }
  }

  private cloud(el: HTMLElement): void {
    const plugin = this.plugin;
    const state = plugin.signIn.kind;
    const s = new Setting(el);
    if (plugin.isSignedIn()) {
      s.setDesc("Signed in").addButton((b) => b.setButtonText("Sign out").onClick(() => new SignOutModal(this.app, plugin).open()));
    } else if (state === "signing_in") {
      s.setDesc("Signing in… Continue in your browser.").addButton((b) => b.setButtonText("Cancel").onClick(() => plugin.cancelSignIn()));
    } else {
      const desc = state === "failed" ? "Sign-in didn't finish." : plugin.engine.snapshot().blockers.includes("signed_out") ? "You're signed out of MindGraph." : "";
      s.setDesc(desc).addButton((b) => b.setButtonText("Sign in").setCta().onClick(() => void plugin.signInToCloud()));
    }
  }

  private server(el: HTMLElement): void {
    const plugin = this.plugin;
    let url = plugin.settings.serverUrl;
    let key = "";
    if (plugin.hasServerKey() && plugin.settings.serverUrl && !plugin.serverMoved()) {
      new Setting(el).setDesc(plugin.settings.serverUrl).addButton((b) => b.setButtonText("Sign out").onClick(() => new SignOutModal(this.app, plugin).open()));
      return;
    }
    if (plugin.serverMoved()) el.createEl("p", { text: "The server address changed. Connect again to use it." });
    new Setting(el).setName("Server URL").addText((t) => t.setPlaceholder("https://").setValue(url).onChange((v) => (url = v)));
    new Setting(el).setName("API key").addText((t) => {
      t.inputEl.type = "password";
      t.onChange((v) => (key = v));
    });
    const status = el.createEl("p");
    new Setting(el).addButton((b) =>
      b
        .setButtonText("Connect")
        .setCta()
        .onClick(async () => {
          const valid = validServerUrl(url);
          if (!valid || !key.trim()) {
            status.setText("Use an https address and an API key.");
            return;
          }
          plugin.settings.serverUrl = valid;
          plugin.setServerKey(key, valid);
          plugin.ensureVaultIdentity();
          await plugin.saveSettings();
          await plugin.engine.checkAll();
        }),
    );
  }
}

class FolderSuggestModal extends FuzzySuggestModal<TFolder> {
  constructor(app: App, private choose: (folder: TFolder) => void) {
    super(app);
    this.setPlaceholder("Choose a folder to share");
  }
  getItems(): TFolder[] {
    const configDir = this.app.vault.configDir;
    return this.app.vault
      .getAllLoadedFiles()
      .filter((f): f is TFolder => f instanceof TFolder && !f.path.startsWith(configDir));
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
  constructor(app: App, private plugin: MindGraphPlugin, private folder: string) {
    super(app);
  }
  onOpen(): void {
    const plugin = this.plugin;
    const n = plugin.notesIn(this.folder).length;
    this.setTitle(`Share ${this.folder || "your whole vault"} with MindGraph?`);
    const el = this.contentEl;
    el.createEl("p", { text: "Search only · Finds notes by meaning." });
    if (plugin.settings.destination === "cloud") el.createEl("p", { cls: "mindgraph-muted", text: "Free." });
    el.createEl("p", { cls: "mindgraph-muted", text: "Includes subfolders added later." });
    if (n > FIRST_SHARE_CAP) el.createEl("p", { text: `Starts with the ${FIRST_SHARE_CAP.toLocaleString()} newest notes.` });
    new Setting(el)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(`Share ${n.toLocaleString()} notes`)
          .setCta()
          .onClick(() => {
            this.close();
            void plugin.shareFolder(this.folder);
          }),
      );
  }
  onClose(): void {
    this.contentEl.empty();
  }
}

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
          .setWarning()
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
          .setWarning()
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
          .setWarning()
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
