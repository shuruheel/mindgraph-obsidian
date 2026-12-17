/**
 * Runs sync passes (spec D15): debounced after vault events, once at start,
 * on Check all notes; one pass at a time; pause, back-off and the one status
 * the status bar shows (UX section 7). No Obsidian API here.
 */

import { parseManifest, type Manifest } from "./manifest";
import type { EligibilityRules, Ineligible } from "./privacy";
import { FatalSyncError, classify, reconcile, renameNote, type Journal, type JournalEntry, type VaultPort } from "./sync";
import type { Destination } from "./destination";

export type Status =
  | { kind: "not_set_up" }
  | { kind: "reading"; done: number; total: number }
  | { kind: "up_to_date" }
  | { kind: "needs_you" }
  | { kind: "paused" }
  | { kind: "offline"; since: number }
  | { kind: "out_of_credits" };

/** Why sending is blocked, shown in S6 under Needs you. */
export type Blocker = "signed_out" | "out_of_credits" | "team_organization" | "organization_unknown" | "other_sender";

export interface EngineState {
  status: Status;
  blockers: Blocker[];
  /** Notes that failed this session, by path, with a short reason. */
  failed: Record<string, string>;
  /** Notes skipped because they look like they hold a secret. */
  skippedSecrets: number;
  /** Shared notes read so far, from the manifest. */
  readCount: number;
  /** Items MindGraph merged into others, which this device can't remove. */
  mergedAway?: number;
}

/**
 * Device-local storage, one entry per destination (D4, D7): a manifest and
 * the journal of note ids handed out since it was last saved. Switching
 * destination and back finds the old records, so nothing is sent twice and
 * removals owed to either destination survive.
 */
export interface ManifestStore {
  load(key: string): unknown;
  save(key: string, value: unknown): void;
}

/** One-person organization check (D16): the member count, or null when unknown. */
export type MemberCount = () => Promise<number | null>;

export interface EngineDeps {
  vault: VaultPort;
  store: ManifestStore;
  destination(): Destination | null;
  rules(): EligibilityRules;
  vaultId(): string | null;
  /** A destination was chosen but its sign-in is gone (D14). */
  signedOut(): boolean;
  /** Only the device that set up sharing sends (D11). */
  isSender(): boolean;
  memberCount: MemberCount;
  sha256(text: string): Promise<string>;
  newId(): string;
  now(): number;
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
  onChange(state: EngineState): void;
  /** A blocker appeared that the reader must act on (one notice each). */
  onBlocker(blocker: Blocker): void;
}

export const FIRST_SHARE_CAP = 2000;
const DEBOUNCE_MS = 2000;
const BACKOFF_MS = [60_000, 120_000, 300_000, 900_000];
const BUSY_MS = 30_000;
/** Notes past the per-pass cap follow after this pause (D15). */
const DEFERRED_MS = 60_000;
/** Progress is saved at most this often during a pass. */
const CHECKPOINT_MS = 5_000;
/** While a Full note is being read, its job is checked this often. */
const READING_POLL_MS = 60_000;
/** A second member joining is noticed within this long while Obsidian stays open. */
const GATE_TTL_MS = 6 * 60 * 60 * 1000;

export class SyncEngine {
  private manifest: Manifest | null = null;
  private timer: unknown = null;
  private running: Promise<void> | null = null;
  private again = false;
  private paused = false;
  private offlineSince: number | null = null;
  private attempts = 0;
  private gate: { key: string; ok: boolean; at: number } | null = null;
  private journal: { key: string; entries: Record<string, JournalEntry> } | null = null;
  /** Bumped by reset() and dispose(): a pass from before it saves nothing more. */
  private epoch = 0;
  private disposed = false;
  private mergedAway = 0;
  private state: EngineState = { status: { kind: "not_set_up" }, blockers: [], failed: {}, skippedSecrets: 0, readCount: 0 };

  constructor(private deps: EngineDeps) {}

  snapshot(): EngineState {
    return this.state;
  }

  /** Run a pass after the vault has been quiet for a moment. */
  schedule(ms = DEBOUNCE_MS): void {
    if (this.disposed) return;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = this.deps.setTimer(() => {
      this.timer = null;
      void this.run();
    }, ms);
  }

  renamed(oldPath: string, newPath: string): void {
    const manifest = this.loadManifest();
    if (!manifest) return;
    renameNote(manifest, oldPath, newPath);
    this.deps.store.save(`manifest:${manifest.destination}`, manifest);
    this.schedule();
  }

  /** The plugin is unloading: no more timers or sends; a running pass stops at the next note. */
  dispose(): void {
    this.disposed = true;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
  }

  /**
   * Whether the panel may send a query for this destination (D16): only
   * after the one-person check has passed, never in a team organization or
   * while the count is unknown.
   */
  canQuery(destinationKey: string): boolean {
    return !!this.gate && this.gate.key === destinationKey && this.gate.ok;
  }

  pause(): void {
    this.paused = true;
    if (this.timer !== null) this.deps.clearTimer(this.timer);
    this.timer = null;
    this.publish({ kind: "paused" });
  }

  resume(): void {
    this.paused = false;
    void this.run();
  }

  isPaused(): boolean {
    return this.paused;
  }

  /** Check all notes, Try again, or a fix: forget back-off and recheck the organization. */
  checkAll(): Promise<void> {
    this.attempts = 0;
    this.gate = null;
    this.state = { ...this.state, failed: {} };
    return this.run();
  }

  /**
   * Leave the current destination (sign-out, switch). Its manifest stays on
   * the device, so signing in again sends nothing twice; `forget` drops it,
   * for after every note was removed.
   */
  reset(forget = false): void {
    const dest = this.deps.destination();
    if (forget && dest) {
      this.deps.store.save(`manifest:${dest.key}`, null);
      this.deps.store.save(`journal:${dest.key}`, null);
    }
    this.epoch++;
    this.manifest = null;
    this.journal = null;
    this.gate = null;
    this.state = { status: { kind: "not_set_up" }, blockers: [], failed: {}, skippedSecrets: 0, readCount: 0 };
    this.deps.onChange(this.state);
  }

  /** Paths this device has sent to the current destination. */
  sentPaths(): string[] {
    return Object.keys(this.loadManifest()?.notes ?? {});
  }

  /** The sent note a result node came from, on the sending device. */
  pathForNode(uid: string): string | undefined {
    const notes = this.loadManifest()?.notes ?? {};
    for (const [path, record] of Object.entries(notes)) if (record.uids?.includes(uid)) return path;
    return undefined;
  }

  /** The note a Full Document belongs to, on the sending device. */
  pathForDocument(uid: string): string | undefined {
    const notes = this.loadManifest()?.notes ?? {};
    for (const [path, record] of Object.entries(notes)) if (record.documents?.some((v) => v.uid === uid)) return path;
    return undefined;
  }

  /** Couldn't read this note → Try again: read it on the next pass, quiet period or not. */
  retryRead(path: string): void {
    const manifest = this.loadManifest();
    const record = manifest?.notes[path];
    if (!manifest || !record) return;
    manifest.notes[path] = { ...record, sha256: "", mtime: 0, retry: true };
    this.deps.store.save(`manifest:${manifest.destination}`, manifest);
    void this.checkAll();
  }

  /** What this device last sent for a note. */
  record(path: string): import("./manifest").NoteRecord | undefined {
    return this.loadManifest()?.notes[path];
  }

  /** Removals still owed to the current destination. */
  pendingCount(): number {
    const m = this.loadManifest();
    return m ? m.pending.filter((p) => p.destination === m.destination).length : 0;
  }

  run(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.pass();
        } while (this.again && !this.paused);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private loadManifest(): Manifest | null {
    const dest = this.deps.destination();
    if (!dest) return null;
    if (!this.manifest || this.manifest.destination !== dest.key) {
      this.manifest = parseManifest(this.deps.store.load(`manifest:${dest.key}`), dest.key);
    }
    return this.manifest;
  }

  private loadJournal(key: string): Journal {
    if (!this.journal || this.journal.key !== key) {
      const raw = this.deps.store.load(`journal:${key}`);
      const entries = raw && typeof raw === "object" ? (raw as Record<string, JournalEntry>) : {};
      this.journal = { key, entries };
    }
    const j = this.journal;
    return {
      recall: (path) => j.entries[path],
      add: (path, entry) => {
        j.entries[path] = entry;
        this.deps.store.save(`journal:${key}`, j.entries);
      },
      entries: () => Object.entries(j.entries),
    };
  }

  /** Save the manifest, then drop journal entries it now covers. */
  private save(manifest: Manifest, epoch: number): void {
    if (epoch !== this.epoch) return;
    this.deps.store.save(`manifest:${manifest.destination}`, manifest);
    const j = this.journal;
    if (!j || j.key !== manifest.destination) return;
    const queued = new Set(manifest.pending.map((p) => p.customId));
    let changed = false;
    for (const [path, entry] of Object.entries(j.entries)) {
      const adopted = Object.values(manifest.notes).some((r) => r.noteId === entry.noteId);
      // A Full entry has no custom_ids: it stays until its note is recorded or
      // its Documents are found by source_uri and queued (sync step 2).
      if (adopted || (!entry.document && entry.ids.every((id) => queued.has(id)))) {
        delete j.entries[path];
        changed = true;
      }
    }
    if (changed) this.deps.store.save(`journal:${j.key}`, j.entries);
  }

  private publish(status: Status, extra: Partial<EngineState> = {}): void {
    this.state = { ...this.state, ...extra, status };
    this.deps.onChange(this.state);
  }

  private block(blocker: Blocker): void {
    if (!this.state.blockers.includes(blocker)) {
      this.state = { ...this.state, blockers: [...this.state.blockers, blocker] };
      this.deps.onBlocker(blocker);
    }
    this.publish(blocker === "out_of_credits" ? { kind: "out_of_credits" } : { kind: "needs_you" });
  }

  private unblock(...blockers: Blocker[]): void {
    this.state = { ...this.state, blockers: this.state.blockers.filter((b) => !blockers.includes(b)) };
  }

  private async pass(): Promise<void> {
    if (this.disposed) return;
    const epoch = this.epoch;
    const dest = this.deps.destination();
    const vaultId = this.deps.vaultId();
    if (!dest || !vaultId) {
      if (this.deps.signedOut()) this.block("signed_out");
      else this.publish({ kind: "not_set_up" });
      return;
    }
    // D16: share only in a one-person organization, checked at every start
    // and again every few hours. A failed check blocks sending, never removals.
    const stale = this.gate !== null && this.deps.now() - this.gate.at > GATE_TTL_MS;
    let canSend = true;
    let recheckGate = false;
    if (!this.gate || this.gate.key !== dest.key || stale) {
      let count: number | null;
      try {
        count = await this.deps.memberCount();
      } catch (error) {
        const c = classify(error);
        if (c instanceof FatalSyncError) return this.fatal(c, epoch);
        count = null;
      }
      if (epoch !== this.epoch) return;
      if (count === null) {
        this.gate = null; // ask again next pass
        this.block("organization_unknown");
        canSend = false;
        recheckGate = true;
      } else {
        this.gate = { key: dest.key, ok: count === 1, at: this.deps.now() };
        if (count !== 1) {
          this.block("team_organization");
          canSend = false;
        } else this.unblock("organization_unknown", "team_organization");
      }
    } else if (!this.gate.ok) {
      this.block("team_organization");
      canSend = false;
    }
    if (this.paused) canSend = false;
    // D11: only the device that set up sharing sends or removes. The check
    // above still runs here, because the panel's queries depend on it.
    if (!this.deps.isSender()) {
      if (recheckGate) this.schedule(BACKOFF_MS[0]);
      this.block("other_sender");
      return;
    }
    this.unblock("other_sender");

    const manifest = this.loadManifest()!;
    let lastSave = this.deps.now();
    try {
      const report = await reconcile(manifest, this.deps.vault, dest.memory, {
        vaultId,
        spaceUid: dest.spaceUid,
        rules: this.deps.rules(),
        sha256: (text) => this.deps.sha256(text),
        newId: () => this.deps.newId(),
        now: () => this.deps.now(),
        send: canSend,
        // D15: a share takes the newest notes first; the rest follow next pass.
        firstShareCap: FIRST_SHARE_CAP,
        journal: this.loadJournal(dest.key),
        documents: dest.documents,
        checkpoint: (now) => {
          if (!now && this.deps.now() - lastSave < CHECKPOINT_MS) return;
          lastSave = this.deps.now();
          this.save(manifest, epoch);
        },
        onProgress: (done, total) => {
          if (total > 0 && epoch === this.epoch) this.publish({ kind: "reading", done, total });
        },
        shouldStop: () => this.paused || this.disposed || epoch !== this.epoch,
      });
      this.save(manifest, epoch);
      if (epoch !== this.epoch) return;
      this.attempts = 0;
      this.offlineSince = null;
      this.unblock("out_of_credits", "signed_out");
      this.mergedAway += report.mergedAway;
      const failed = { ...this.state.failed };
      for (const path of [...report.sent, ...report.removed]) delete failed[path];
      Object.assign(failed, report.failed);
      for (const path of report.couldntRead) failed[path] = "couldn't read";
      const skippedSecrets = Object.values(report.skipped).filter((r: Ineligible) => r === "secret").length;
      const readCount = Object.keys(manifest.notes).length;
      const extra = { failed, skippedSecrets, readCount, mergedAway: this.mergedAway };
      // The next pass: deferred notes, a Full read to check on, an edit
      // becoming quiet, or the organization check, whichever is first.
      const waits: number[] = [];
      if (report.deferred > 0 && !report.stopped) waits.push(DEFERRED_MS);
      if (report.reading > 0 || report.waiting > 0) waits.push(READING_POLL_MS);
      if (report.nextAt !== null) waits.push(Math.max(1_000, report.nextAt - this.deps.now()));
      if (recheckGate) waits.push(BACKOFF_MS[0]);
      if (waits.length > 0) this.schedule(Math.min(...waits));
      if (report.stopped || this.paused) this.publish({ kind: "paused" }, extra);
      else if (Object.keys(failed).length > 0 || this.state.blockers.length > 0) this.publish({ kind: "needs_you" }, extra);
      else if (report.deferred > 0) this.publish({ kind: "reading", done: readCount, total: readCount + report.deferred }, extra);
      else if (report.reading > 0) this.publish({ kind: "reading", done: readCount - report.reading, total: readCount }, extra);
      else this.publish({ kind: "up_to_date" }, extra);
    } catch (error) {
      // Whatever was done before the error is kept, pending removals included.
      this.save(manifest, epoch);
      if (!(error instanceof FatalSyncError)) throw error;
      this.fatal(error, epoch);
    }
  }

  private fatal(error: FatalSyncError, epoch: number): void {
    if (epoch !== this.epoch || this.disposed) return;
    switch (error.kind) {
      case "signed_out":
        this.block("signed_out");
        return;
      case "out_of_credits":
        this.block("out_of_credits");
        return;
      case "busy":
        this.schedule(BUSY_MS);
        return;
      case "unreachable": {
        this.offlineSince ??= this.deps.now();
        this.publish({ kind: "offline", since: this.offlineSince });
        const wait = BACKOFF_MS[Math.min(this.attempts, BACKOFF_MS.length - 1)];
        this.attempts++;
        this.schedule(wait);
        return;
      }
    }
  }
}

/** The one status, as the status bar and S6 title show it (UX copy deck). */
const STATUS_TEXT: Record<Status["kind"], string> = {
  not_set_up: "MindGraph · not set up",
  reading: "MindGraph · reading",
  up_to_date: "MindGraph · up to date",
  needs_you: "MindGraph · needs you",
  paused: "MindGraph · paused",
  offline: "MindGraph · offline",
  out_of_credits: "MindGraph · out of credits",
};

/** A folder waiting to be confirmed on this device needs the reader even when every note is read. */
export function withUnconfirmed(status: Status, unconfirmed: number): Status {
  return status.kind === "up_to_date" && unconfirmed > 0 ? { kind: "needs_you" } : status;
}

export function statusText(status: Status): string {
  if (status.kind === "reading") return `MindGraph · reading ${status.done} of ${status.total}`;
  return STATUS_TEXT[status.kind];
}
