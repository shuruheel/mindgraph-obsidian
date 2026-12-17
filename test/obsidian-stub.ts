/**
 * A stand-in for the parts of the Obsidian API the screens use, so the state ×
 * screen fixtures can render in happy-dom. Not a model of Obsidian's behaviour:
 * Setting rows are plain divs whose text the tests read.
 */

type ElOpts = { text?: string; cls?: string; type?: string; placeholder?: string; attr?: Record<string, string> };

declare global {
  interface HTMLElement {
    createEl<K extends keyof HTMLElementTagNameMap>(tag: K, o?: ElOpts | string): HTMLElementTagNameMap[K];
    createDiv(o?: ElOpts | string): HTMLDivElement;
    createSpan(o?: ElOpts | string): HTMLSpanElement;
    empty(): void;
    addClass(...cls: string[]): void;
    setText(text: string): void;
  }
}

function make<K extends keyof HTMLElementTagNameMap>(parent: HTMLElement, tag: K, o?: ElOpts | string) {
  const el = parent.ownerDocument.createElement(tag);
  const opts: ElOpts = typeof o === "string" ? { cls: o } : (o ?? {});
  if (opts.text !== undefined) el.textContent = opts.text;
  if (opts.cls) el.className = opts.cls;
  if (opts.type) el.setAttribute("type", opts.type);
  if (opts.placeholder) el.setAttribute("placeholder", opts.placeholder);
  for (const [k, v] of Object.entries(opts.attr ?? {})) el.setAttribute(k, v);
  parent.appendChild(el);
  return el;
}

export function installDomHelpers(): void {
  const proto = HTMLElement.prototype;
  proto.createEl = function <K extends keyof HTMLElementTagNameMap>(this: HTMLElement, tag: K, o?: ElOpts | string) {
    return make(this, tag, o);
  };
  proto.createDiv = function (o) {
    return make(this, "div", o);
  };
  proto.createSpan = function (o) {
    return make(this, "span", o);
  };
  proto.empty = function () {
    this.replaceChildren();
  };
  proto.addClass = function (...cls) {
    this.classList.add(...cls);
  };
  proto.setText = function (text) {
    this.textContent = text;
  };
}
if (typeof HTMLElement !== "undefined") installDomHelpers();

export class App {}
export class TFile {}
export class TFolder {
  constructor(public path = "") {}
}
export class MarkdownView {}
export class Notice {
  constructor(public message: unknown) {}
  hide(): void {}
}
export const Platform = { isMacOS: false, isWin: false, isMobile: false };

export function debounce<T extends unknown[]>(fn: (...args: T) => unknown) {
  return (...args: T) => void fn(...args);
}

class ButtonComponent {
  constructor(public buttonEl: HTMLButtonElement) {}
  setButtonText(t: string) {
    this.buttonEl.textContent = t;
    return this;
  }
  setCta() {
    this.buttonEl.classList.add("mod-cta");
    return this;
  }
  setWarning() {
    this.buttonEl.classList.add("mod-warning");
    return this;
  }
  setDestructive() {
    this.buttonEl.classList.add("mod-warning");
    return this;
  }
  setIcon(icon: string) {
    this.buttonEl.setAttribute("data-icon", icon);
    return this;
  }
  setTooltip(t: string) {
    this.buttonEl.setAttribute("aria-label", t);
    return this;
  }
  setDisabled(d: boolean) {
    this.buttonEl.disabled = d;
    return this;
  }
  onClick(fn: () => unknown) {
    this.buttonEl.addEventListener("click", () => void fn());
    return this;
  }
}

class DropdownComponent {
  constructor(public selectEl: HTMLSelectElement) {}
  addOption(value: string, label: string) {
    const o = this.selectEl.createEl("option", { text: label });
    o.value = value;
    return this;
  }
  setValue(v: string) {
    this.selectEl.value = v;
    return this;
  }
  setDisabled(d: boolean) {
    this.selectEl.disabled = d;
    return this;
  }
  onChange(fn: (v: string) => unknown) {
    this.selectEl.addEventListener("change", () => void fn(this.selectEl.value));
    return this;
  }
}

class TextComponent {
  constructor(public inputEl: HTMLInputElement) {}
  setPlaceholder(p: string) {
    this.inputEl.placeholder = p;
    return this;
  }
  setValue(v: string) {
    this.inputEl.value = v;
    return this;
  }
  onChange(fn: (v: string) => unknown) {
    this.inputEl.addEventListener("input", () => void fn(this.inputEl.value));
    return this;
  }
}

export class Setting {
  settingEl: HTMLDivElement;
  nameEl: HTMLDivElement;
  descEl: HTMLDivElement;
  controlEl: HTMLDivElement;
  constructor(container: HTMLElement) {
    this.settingEl = container.createDiv({ cls: "setting-item" });
    this.nameEl = this.settingEl.createDiv({ cls: "setting-item-name" });
    this.descEl = this.settingEl.createDiv({ cls: "setting-item-description" });
    this.controlEl = this.settingEl.createDiv({ cls: "setting-item-control" });
  }
  setName(t: string) {
    this.nameEl.textContent = t;
    return this;
  }
  setDesc(t: string) {
    this.descEl.textContent = t;
    return this;
  }
  setHeading() {
    this.settingEl.classList.add("setting-item-heading");
    return this;
  }
  addButton(cb: (b: ButtonComponent) => unknown) {
    cb(new ButtonComponent(this.controlEl.createEl("button")));
    return this;
  }
  addExtraButton(cb: (b: ButtonComponent) => unknown) {
    cb(new ButtonComponent(this.controlEl.createEl("button", { cls: "extra" })));
    return this;
  }
  addDropdown(cb: (d: DropdownComponent) => unknown) {
    cb(new DropdownComponent(this.controlEl.createEl("select")));
    return this;
  }
  addText(cb: (t: TextComponent) => unknown) {
    cb(new TextComponent(this.controlEl.createEl("input")));
    return this;
  }
}

export class Modal {
  contentEl: HTMLDivElement;
  titleEl: HTMLDivElement;
  modalEl: HTMLDivElement;
  constructor(public app: unknown) {
    this.modalEl = document.body.createDiv({ cls: "modal" });
    this.titleEl = this.modalEl.createDiv({ cls: "modal-title" });
    this.contentEl = this.modalEl.createDiv({ cls: "modal-content" });
  }
  setTitle(t: string) {
    this.titleEl.textContent = t;
    return this;
  }
  open(): void {
    this.onOpen();
  }
  close(): void {
    this.onClose();
    this.modalEl.remove();
  }
  onOpen(): void {}
  onClose(): void {}
}

export class FuzzySuggestModal<T> extends Modal {
  setPlaceholder(_p: string): void {}
  getItems(): T[] {
    return [];
  }
}

export class ItemView {
  app: unknown;
  contentEl: HTMLDivElement;
  constructor(public leaf: { app?: unknown }) {
    this.app = leaf.app;
    this.contentEl = document.body.createDiv({ cls: "view-content" });
  }
  registerEvent(_e: unknown): void {}
}

type Def = {
  type?: "group" | "list";
  heading?: string;
  items?: Def[];
  emptyState?: string;
  addItem?: { name: string; action: (el: HTMLElement) => void };
  name?: string;
  desc?: string;
  visible?: boolean | (() => boolean);
  render?: (setting: Setting, group: unknown) => void;
};

const shown = (d: Def) => (typeof d.visible === "function" ? d.visible() : d.visible !== false);

/** Renders declarative settings (Obsidian 1.13+) the way the app lays them out. */
function renderDef(container: HTMLElement, d: Def): void {
  if (!shown(d)) return;
  if (d.type) {
    if (d.heading) new Setting(container).setName(d.heading).setHeading();
    if (d.addItem) {
      const add = d.addItem;
      const button = container.createEl("button", { text: add.name });
      button.addEventListener("click", () => add.action(button));
    }
    const items = (d.items ?? []).filter(shown);
    if (d.type === "list" && items.length === 0 && d.emptyState) container.createEl("p", { text: d.emptyState });
    for (const item of items) renderDef(container, item);
    return;
  }
  const s = new Setting(container);
  if (d.name) s.setName(d.name);
  if (d.desc) s.setDesc(d.desc);
  d.render?.(s, null);
}

export class PluginSettingTab {
  containerEl: HTMLDivElement;
  constructor(public app: unknown, public plugin: unknown) {
    this.containerEl = document.body.createDiv({ cls: "settings" });
  }
  getSettingDefinitions(): Def[] {
    return [];
  }
  display(): void {
    this.containerEl.empty();
    for (const d of this.getSettingDefinitions()) renderDef(this.containerEl, d);
  }
  update(): void {
    this.display();
  }
  hide(): void {}
}

export class Plugin {}
export async function requestUrl(): Promise<never> {
  throw new Error("requestUrl is not available in fixtures");
}
