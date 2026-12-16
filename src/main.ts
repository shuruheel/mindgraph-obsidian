import { App, ItemView, Plugin, PluginSettingTab, Setting, WorkspaceLeaf } from "obsidian";
import type { SharedFolder } from "./privacy";

export const VIEW_TYPE = "mindgraph-panel";

/**
 * What `data.json` may hold (spec D4): never tokens, keys, note text,
 * results or the manifest. Those live in SecretStorage or device storage.
 */
export interface Settings {
  vaultId: string | null;
  destination: "cloud" | "server" | "local" | null;
  serverUrl: string;
  folders: SharedFolder[];
}

const DEFAULTS: Settings = { vaultId: null, destination: null, serverUrl: "", folders: [] };

export default class MindGraphPlugin extends Plugin {
  settings: Settings = { ...DEFAULTS };
  private statusEl: HTMLElement | null = null;

  async onload(): Promise<void> {
    this.settings = { ...DEFAULTS, ...((await this.loadData()) as Partial<Settings> | null) };
    this.registerView(VIEW_TYPE, (leaf) => new MindGraphView(leaf, this));
    this.addRibbonIcon("brain-circuit", "Open panel", () => void this.openPanel());
    this.addCommand({ id: "open-panel", name: "Open panel", callback: () => void this.openPanel() });
    this.statusEl = this.addStatusBarItem();
    this.addSettingTab(new MindGraphSettingTab(this.app, this));
    this.refreshStatus();
  }

  status(): string {
    return this.settings.destination ? "MindGraph · up to date" : "MindGraph · not set up";
  }

  refreshStatus(): void {
    this.statusEl?.setText(this.status());
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.refreshStatus();
  }

  async openPanel(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
    const leaf = existing ?? this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: true });
    this.app.workspace.revealLeaf(leaf);
  }

  openSettings(): void {
    // `setting` is not in the public typings; opening our tab is the documented intent.
    const setting = (this.app as unknown as { setting?: { open(): void; openTabById(id: string): void } }).setting;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }
}

class MindGraphView extends ItemView {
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
    this.render();
  }
  render(): void {
    const root = this.contentEl;
    root.empty();
    if (!this.plugin.settings.destination) {
      root.createEl("p", { text: "MindGraph isn't set up." });
      const button = root.createEl("button", { text: "Set up MindGraph", cls: "mod-cta" });
      button.addEventListener("click", () => this.plugin.openSettings());
      return;
    }
    root.createEl("p", { text: "Nothing related yet." });
  }
}

class MindGraphSettingTab extends PluginSettingTab {
  constructor(app: App, private plugin: MindGraphPlugin) {
    super(app, plugin);
  }
  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    new Setting(containerEl).setName("Where MindGraph runs").addDropdown((dropdown) =>
      dropdown
        .addOption("", "")
        .addOption("cloud", "MindGraph Cloud")
        .addOption("server", "Another server")
        .addOption("local", "This computer")
        .setValue(this.plugin.settings.destination ?? "")
        .onChange(async (value) => {
          this.plugin.settings.destination = (value || null) as Settings["destination"];
          await this.plugin.saveSettings();
          this.display();
        }),
    );
    new Setting(containerEl).setName("Shared folders").setHeading();
    if (this.plugin.settings.folders.length === 0) {
      containerEl.createEl("p", { text: "No shared folders yet." });
    }
  }
}
