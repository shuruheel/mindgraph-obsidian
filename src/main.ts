import { FileSystemAdapter, Notice, Platform, Plugin, TFile, TFolder, requestUrl, type TAbstractFile } from "obsidian";
import { linkCheck } from "./links";
import {
  CLOUD_DASHBOARD,
  CloudSession,
  beginSignIn,
  exchangeCode,
  pollForCode,
  type SessionInfo,
  type SessionStore,
  type TokenSet,
} from "./cloud-auth";
import { cloudDestination, serverDestination, withStatus, type Destination } from "./destination";
import { SyncEngine, statusText, withUnconfirmed, type Blocker, type EngineState, type Status } from "./engine";
import type { Manifest } from "./manifest";
import { inFolder, type EligibilityRules, type SharedFolder } from "./privacy";
import { requestUrlFetch } from "./transport";
import { MindGraphSettingTab, MindGraphView, ShareFolderModal, StatusModal, StopSharingModal, VIEW_TYPE } from "./ui";

/**
 * What `data.json` may hold (spec D4): never tokens, keys, note text,
 * results or the manifest. Those live in SecretStorage or device storage.
 */
export interface Settings {
  vaultId: string | null;
  destination: "cloud" | "server" | null;
  serverUrl: string;
  folders: SharedFolder[];
}

const DEFAULTS: Settings = { vaultId: null, destination: null, serverUrl: "", folders: [] };

/** Device-local storage keys (never synced, never in the vault). */
const LOCAL = {
  /** Before per-destination storage; adopted once, then cleared. */
  legacyManifest: "mindgraph-manifest",
  /** The server address the stored API key was given for (D3). */
  serverUrl: "mindgraph-server-url",
  deviceId: "mindgraph-device-id",
  /** The vault id this device sends for (D11). */
  sender: "mindgraph-sender",
  session: "mindgraph-session",
  /**
   * Shared folders confirmed on this device. A folder that reaches data.json
   * any other way (synced from another device, edited by hand) is neither
   * sent nor looked up from here until the reader confirms it (review, 2026-12-16).
   */
  confirmed: "mindgraph-confirmed-folders",
} as const;

/** SecretStorage ids (spec D3). */
const SECRET = {
  access: "mindgraph-obsidian-access",
  refresh: "mindgraph-obsidian-refresh",
  serverKey: "mindgraph-obsidian-server-key",
} as const;

export type SignInState = { kind: "idle" } | { kind: "signing_in" } | { kind: "failed" };

export default class MindGraphPlugin extends Plugin {
  settings: Settings = { ...DEFAULTS };
  engine!: SyncEngine;
  session!: CloudSession;
  signIn: SignInState = { kind: "idle" };
  readonly fetchFn = requestUrlFetch(requestUrl);
  private statusEl: HTMLElement | null = null;
  private signInCancelled = false;
  private listeners = new Set<() => void>();

  async onload(): Promise<void> {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
    this.session = new CloudSession(this.sessionStore(), this.fetchFn, () => this.changed());
    this.engine = new SyncEngine({
      vault: {
        files: () => this.sharedNotes().map((f) => ({ path: f.path, title: f.basename, mtime: f.stat.mtime })),
        read: (path) => {
          const file = this.app.vault.getFileByPath(path);
          if (!file) return Promise.reject(new Error("missing"));
          return this.app.vault.cachedRead(file);
        },
      },
      store: {
        load: (key) => {
          const value = this.app.loadLocalStorage(`mindgraph-${key}`) as unknown;
          if (value != null || !key.startsWith("manifest:")) return value;
          const legacy = this.app.loadLocalStorage(LOCAL.legacyManifest) as Manifest | null;
          if (legacy?.destination !== key.slice("manifest:".length)) return value;
          this.app.saveLocalStorage(`mindgraph-${key}`, legacy);
          this.app.saveLocalStorage(LOCAL.legacyManifest, null);
          return legacy;
        },
        save: (key, value) => this.app.saveLocalStorage(`mindgraph-${key}`, value),
      },
      destination: () => this.destination(),
      rules: () => this.rules(),
      vaultId: () => this.settings.vaultId,
      signedOut: () => this.settings.destination === "cloud" && !this.isSignedIn(),
      isSender: () => this.isSender(),
      memberCount: () => this.memberCount(),
      sha256: async (text) => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      },
      newId: () => crypto.randomUUID(),
      now: () => Date.now(),
      setTimer: (fn, ms) => window.setTimeout(fn, ms),
      clearTimer: (handle) => window.clearTimeout(handle as number),
      onChange: (state) => this.onEngineChange(state),
      onBlocker: (blocker) => this.notifyBlocker(blocker),
    });

    this.registerView(VIEW_TYPE, (leaf) => new MindGraphView(leaf, this));
    this.addRibbonIcon("brain-circuit", "Open panel", () => void this.openPanel());
    this.addSettingTab(new MindGraphSettingTab(this.app, this));
    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("mod-clickable");
    this.statusEl.addEventListener("click", () => new StatusModal(this.app, this).open());
    this.registerCommands();

    this.app.workspace.onLayoutReady(() => {
      // Registered after layout so the vault's initial create events don't count.
      this.registerEvent(this.app.vault.on("create", (f) => this.onVaultChange(f)));
      this.registerEvent(this.app.vault.on("modify", (f) => this.onVaultChange(f)));
      this.registerEvent(this.app.vault.on("delete", (f) => this.onVaultChange(f)));
      this.registerEvent(this.app.vault.on("rename", (f, old) => void this.onRename(f, old)));
      this.registerEvent(this.app.workspace.on("file-menu", (menu, file) => this.folderMenu(menu, file)));
      // Reconcile at every start (D15).
      void this.engine.run();
    });
    this.refreshStatus();
  }

  onunload(): void {
    this.signInCancelled = true;
    this.engine?.dispose();
  }

  // ---- state ---------------------------------------------------------------

  /** Views and the settings tab re-render on any change. */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private changed(): void {
    this.refreshStatus();
    for (const fn of this.listeners) fn();
  }

  private onEngineChange(_state: EngineState): void {
    this.changed();
  }

  refreshStatus(): void {
    this.statusEl?.setText(statusText(this.status()));
  }

  /** The engine's status, except that a folder waiting to be confirmed here needs you. */
  status(): Status {
    return withUnconfirmed(this.engine.snapshot().status, this.unconfirmedFolders().length);
  }

  /** data.json changed on disk, usually through sync: take the new list, confirm nothing. */
  async onExternalSettingsChange(): Promise<void> {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
    this.changed();
    this.engine.schedule();
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.changed();
  }

  rules(): EligibilityRules {
    const confirmed = new Set(this.confirmedPaths());
    return {
      folders: this.settings.folders.filter((f) => confirmed.has(f.path)),
      excluded: [this.app.vault.configDir],
      caseInsensitive: Platform.isMacOS || Platform.isWin,
      throughLink: this.linkCheck(),
    };
  }

  /**
   * D12 on desktop, where a vault can hold symbolic links; phones have none to
   * follow. The plugin's only use of Node's fs: `realpathSync` on notes in
   * shared folders, which reads no file contents. Obsidian's API can't tell a
   * symbolic link apart, and one could lead outside the vault.
   */
  private linkCheck(): ((path: string) => boolean) | undefined {
    const adapter = this.app.vault.adapter;
    if (!Platform.isDesktopApp || !(adapter instanceof FileSystemAdapter)) return undefined;
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- desktop only, guarded above
    const fs = require("fs") as typeof import("fs");
    return linkCheck(adapter.getBasePath(), (p) => fs.realpathSync(p), Platform.isMacOS || Platform.isWin);
  }

  destination(): Destination | null {
    if (this.settings.destination === "cloud") return cloudDestination(this.session, this.fetchFn);
    if (this.settings.destination === "server") {
      const key = this.app.secretStorage.getSecret(SECRET.serverKey);
      if (!this.settings.serverUrl || !key || this.serverMoved()) return null;
      return serverDestination(this.settings.serverUrl, key, this.fetchFn);
    }
    return null;
  }

  isSignedIn(): boolean {
    return this.session.info() !== null;
  }

  private deviceId(): string {
    let id = this.app.loadLocalStorage(LOCAL.deviceId) as string | null;
    if (!id) {
      id = crypto.randomUUID();
      this.app.saveLocalStorage(LOCAL.deviceId, id);
    }
    return id;
  }

  /**
   * The device that first sets up sharing becomes the vault's sender (D11).
   * A device that finds a vault id already set (data.json synced from another
   * device) only reads; taking over is roadmap item 14.
   */
  ensureVaultIdentity(): void {
    if (this.settings.vaultId) return;
    this.settings.vaultId = crypto.randomUUID();
    this.app.saveLocalStorage(LOCAL.sender, this.settings.vaultId);
  }

  isSender(): boolean {
    return !!this.settings.vaultId && this.app.loadLocalStorage(LOCAL.sender) === this.settings.vaultId;
  }

  private sessionStore(): SessionStore {
    const secrets = () => this.app.secretStorage;
    return {
      load: (): TokenSet | null => {
        const info = this.app.loadLocalStorage(LOCAL.session) as SessionInfo | null;
        const accessToken = secrets().getSecret(SECRET.access);
        if (!info || !accessToken) return null;
        return { ...info, accessToken, refreshToken: secrets().getSecret(SECRET.refresh) };
      },
      save: (t: TokenSet) => {
        secrets().setSecret(SECRET.access, t.accessToken);
        secrets().setSecret(SECRET.refresh, t.refreshToken ?? "");
        const info: SessionInfo = {
          baseUrl: t.baseUrl,
          tokenEndpoint: t.tokenEndpoint,
          orgId: t.orgId,
          agentUid: t.agentUid,
          expiresAt: t.expiresAt,
        };
        this.app.saveLocalStorage(LOCAL.session, info);
      },
      clear: () => {
        // SecretStorage has no delete; an empty value reads as signed out.
        secrets().setSecret(SECRET.access, "");
        secrets().setSecret(SECRET.refresh, "");
        this.app.saveLocalStorage(LOCAL.session, null);
      },
    };
  }

  /**
   * The key is given for one address, kept with it on this device. data.json
   * syncs, so a changed address there must not receive the key or notes
   * without the reader connecting again.
   */
  setServerKey(key: string, url = ""): void {
    this.app.secretStorage.setSecret(SECRET.serverKey, key.trim());
    this.app.saveLocalStorage(LOCAL.serverUrl, key.trim() ? url : null);
  }

  /** The address in settings is not the one this device connected to. */
  serverMoved(): boolean {
    return this.hasServerKey() && this.app.loadLocalStorage(LOCAL.serverUrl) !== this.settings.serverUrl;
  }

  hasServerKey(): boolean {
    return !!this.app.secretStorage.getSecret(SECRET.serverKey);
  }

  /**
   * One-person organization check (D16). Cloud: `GET /v1/connect/organization`
   * (a device token cannot read the management routes). Unknown fails closed.
   * Another server has no organizations to share with.
   */
  private async memberCount(): Promise<number | null> {
    if (this.settings.destination === "server") return 1;
    const info = this.session.info();
    if (!info) return null;
    let res: Response;
    try {
      const token = await this.session.accessToken();
      res = await this.fetchFn(`${info.baseUrl}/v1/connect/organization`, {
        method: "GET",
        headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      });
    } catch (error) {
      throw withStatus(error); // offline or signed out, not "unknown"
    }
    if (res.status === 401) throw { status: 401 };
    if (!res.ok) return null;
    const body = (await res.json()) as { member_count?: unknown };
    return typeof body.member_count === "number" ? body.member_count : null;
  }

  // ---- sign-in -------------------------------------------------------------

  async signInToCloud(): Promise<void> {
    if (this.signIn.kind === "signing_in") return;
    this.signInCancelled = false;
    this.signIn = { kind: "signing_in" };
    this.changed();
    try {
      const pending = await beginSignIn({
        dashboard: CLOUD_DASHBOARD,
        deviceId: this.deviceId(),
        deviceLabel: `Obsidian · ${this.app.vault.getName()}`,
      });
      window.open(pending.authorizeUrl);
      const authorized = await pollForCode(pending, this.fetchFn, { cancelled: () => this.signInCancelled });
      const tokens = await exchangeCode(pending, authorized, this.fetchFn);
      this.sessionStore().save(tokens);
      this.signIn = { kind: "idle" };
      this.settings.destination = "cloud";
      this.ensureVaultIdentity();
      await this.saveSettings();
      await this.engine.checkAll();
    } catch {
      this.signIn = this.signInCancelled ? { kind: "idle" } : { kind: "failed" };
      this.changed();
    }
  }

  cancelSignIn(): void {
    this.signInCancelled = true;
  }

  /**
   * Sign out or switch destination (D3). `remove`: stop sharing everything
   * first; pending removals must finish, or the sign-out waits.
   */
  async leaveDestination(remove: boolean): Promise<boolean> {
    if (remove) {
      const folders = this.settings.folders;
      this.settings.folders = [];
      await this.saveSettings();
      await this.engine.checkAll();
      if (this.engine.pendingCount() > 0 || this.engine.sentPaths().length > 0) {
        this.settings.folders = folders;
        await this.saveSettings();
        return false;
      }
      this.settings.folders = folders;
    }
    // Removed: nothing is left to track. Kept there: the records stay on this
    // device, so signing in again sends nothing twice (D7).
    this.engine.reset(remove);
    if (this.settings.destination === "cloud") this.sessionStore().clear();
    if (this.settings.destination === "server") this.setServerKey("");
    this.settings.destination = null;
    await this.saveSettings();
    return true;
  }

  // ---- folders -------------------------------------------------------------

  sharedFolder(path: string): SharedFolder | undefined {
    return this.settings.folders.find((f) => f.path === path);
  }

  /** Paths confirmed on this device; the first run of this version adopts the list as it stands. */
  private confirmedPaths(): string[] {
    const stored = this.app.loadLocalStorage(LOCAL.confirmed) as unknown;
    if (Array.isArray(stored)) return stored.filter((p): p is string => typeof p === "string");
    const adopted = this.settings.folders.map((f) => f.path);
    this.app.saveLocalStorage(LOCAL.confirmed, adopted);
    return adopted;
  }

  private setConfirmed(paths: string[]): void {
    this.app.saveLocalStorage(LOCAL.confirmed, [...new Set(paths)]);
  }

  /** Shared folders in data.json that this device hasn't confirmed (S6, Needs you). */
  unconfirmedFolders(): SharedFolder[] {
    const confirmed = new Set(this.confirmedPaths());
    return this.settings.folders.filter((f) => !confirmed.has(f.path));
  }

  async confirmFolder(path: string): Promise<void> {
    this.setConfirmed([...this.confirmedPaths(), path]);
    this.changed();
    await this.engine.checkAll();
  }

  async shareFolder(path: string, level: "full" | "search" = "search"): Promise<void> {
    this.ensureVaultIdentity();
    this.settings.folders = [...this.settings.folders.filter((f) => f.path !== path), { path, level }];
    this.setConfirmed([...this.confirmedPaths(), path]);
    await this.saveSettings();
    await this.engine.checkAll();
  }

  async stopSharing(path: string): Promise<void> {
    this.settings.folders = this.settings.folders.filter((f) => f.path !== path);
    this.setConfirmed(this.confirmedPaths().filter((p) => p !== path));
    await this.saveSettings();
    await this.engine.checkAll();
    if (this.engine.pendingCount() === 0) new Notice(`${path} is no longer shared with MindGraph.`);
  }

  /** Remove vault (S7): every folder stops being shared, here and in data.json. */
  async stopSharingAll(): Promise<void> {
    this.settings.folders = [];
    this.setConfirmed([]);
    await this.saveSettings();
    await this.engine.checkAll();
  }

  /**
   * Markdown notes under a folder, found by walking that folder only (S2, S3).
   * The plugin never lists the rest of the vault (D12).
   */
  notesIn(path: string): TFile[] {
    const ci = this.rules().caseInsensitive;
    const root = path ? this.app.vault.getFolderByPath(path) : this.app.vault.getRoot();
    const notes: TFile[] = [];
    const walk = (folder: TFolder) => {
      for (const child of folder.children) {
        if (inFolder(child.path, this.app.vault.configDir, ci)) continue;
        if (child instanceof TFolder) walk(child);
        else if (child instanceof TFile && child.extension.toLowerCase() === "md") notes.push(child);
      }
    };
    if (root) walk(root);
    return notes;
  }

  /** The notes in shared folders, the only ones the sync ever lists (D12). */
  sharedNotes(): TFile[] {
    const notes = new Map<string, TFile>();
    for (const folder of this.settings.folders) for (const note of this.notesIn(folder.path)) notes.set(note.path, note);
    return [...notes.values()];
  }

  readIn(path: string): number {
    const ci = this.rules().caseInsensitive;
    return this.engine.sentPaths().filter((p) => inFolder(p, path, ci)).length;
  }

  // ---- events --------------------------------------------------------------

  private onVaultChange(file: TAbstractFile): void {
    if (file instanceof TFolder || file.path.toLowerCase().endsWith(".md")) this.engine.schedule();
  }

  private async onRename(file: TAbstractFile, oldPath: string): Promise<void> {
    if (file instanceof TFolder) {
      // The shared-folder list follows renames (D12).
      let moved = false;
      this.settings.folders = this.settings.folders.map((f) => {
        if (f.path === oldPath || f.path.startsWith(`${oldPath}/`)) {
          moved = true;
          return { ...f, path: file.path + f.path.slice(oldPath.length) };
        }
        return f;
      });
      const follow = (p: string) => (p === oldPath || p.startsWith(`${oldPath}/`) ? file.path + p.slice(oldPath.length) : p);
      this.setConfirmed(this.confirmedPaths().map(follow));
      if (moved) await this.saveSettings();
      for (const sent of this.engine.sentPaths()) {
        if (sent.startsWith(`${oldPath}/`)) this.engine.renamed(sent, file.path + sent.slice(oldPath.length));
      }
      this.engine.schedule();
      return;
    }
    this.engine.renamed(oldPath, file.path);
  }

  private folderMenu(menu: import("obsidian").Menu, file: TAbstractFile): void {
    if (!(file instanceof TFolder)) return;
    if (this.sharedFolder(file.path)) {
      menu.addItem((item) =>
        item
          .setTitle("Stop sharing with MindGraph…")
          .setIcon("brain-circuit")
          .onClick(() => new StopSharingModal(this.app, this, file.path).open()),
      );
    } else {
      menu.addItem((item) =>
        item
          .setTitle("Share with MindGraph…")
          .setIcon("brain-circuit")
          .onClick(() => new ShareFolderModal(this.app, this, file.path).open()),
      );
    }
  }

  private notifyBlocker(blocker: Blocker): void {
    const make = (text: string, action?: { label: string; run: () => void }) => {
      const frag = document.createDocumentFragment();
      frag.createSpan({ text });
      if (action) {
        const button = frag.createEl("button", { text: action.label });
        button.addClass("mindgraph-notice-action");
        button.addEventListener("click", action.run);
      }
      new Notice(frag, 0);
    };
    switch (blocker) {
      case "signed_out":
        make("You're signed out of MindGraph.", { label: "Sign in", run: () => void this.signInToCloud() });
        break;
      case "out_of_credits":
        make("MindGraph is out of credits.", { label: "Add credits", run: () => window.open(`${CLOUD_DASHBOARD}/dashboard/billing`) });
        break;
      case "team_organization":
        make("MindGraph paused: sharing is available in organizations with one member.");
        break;
      // organization_unknown and other_sender are shown in S2 and S6 only.
    }
  }

  private registerCommands(): void {
    this.addCommand({ id: "open-panel", name: "Open panel", callback: () => void this.openPanel() });
    this.addCommand({
      id: "ask",
      name: "Ask about your notes",
      callback: async () => {
        await this.openPanel();
        const view = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]?.view;
        if (view instanceof MindGraphView) view.focusAsk();
      },
    });
    this.addCommand({
      id: "keep-private",
      name: "Keep this note private",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) {
          // The only write the plugin makes to the vault (invariant 3).
          void this.app.fileManager.processFrontMatter(file, (front) => {
            front.mindgraph = "private";
          });
        }
        return true;
      },
    });
    this.addCommand({
      id: "share-note",
      name: "Share this note",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        const front = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : undefined;
        const flag = String(front?.mindgraph ?? "").toLowerCase();
        if (!file || (flag !== "private" && flag !== "skip")) return false;
        if (!checking) {
          void this.app.fileManager.processFrontMatter(file, (fm) => {
            delete fm.mindgraph;
          });
        }
        return true;
      },
    });
    this.addCommand({
      id: "pause",
      name: "Pause reading notes",
      checkCallback: (checking) => {
        if (this.engine.isPaused()) return false;
        if (!checking) this.engine.pause();
        return true;
      },
    });
    this.addCommand({
      id: "resume",
      name: "Resume reading notes",
      checkCallback: (checking) => {
        if (!this.engine.isPaused()) return false;
        if (!checking) this.engine.resume();
        return true;
      },
    });
    this.addCommand({ id: "status", name: "Show status", callback: () => new StatusModal(this.app, this).open() });
  }

  async openPanel(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    await this.app.workspace.revealLeaf(leaf);
  }

  openSettings(): void {
    // `setting` is not in the public typings; opening our tab is the documented intent.
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }
}
