/**
 * Runs sync passes (spec D15): debounced after vault events, once at start,
 * on Check all notes; one pass at a time; pause, back-off and the one status
 * the status bar shows (UX section 7). No Obsidian API here.
 */

import { parseManifest, type Manifest } from "./manifest";
import type { EligibilityRules, Ineligible } from "./privacy";
import { FatalSyncError, reconcile, renameNote, type VaultPort } from "./sync";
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
}

export interface ManifestStore {
  load(): unknown;
  save(manifest: Manifest): void;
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
  private state: EngineState = { status: { kind: "not_set_up" }, blockers: [], failed: {}, skippedSecrets: 0, readCount: 0 };

  constructor(private deps: EngineDeps) {}

  snapshot(): EngineState {
    return this.state;
  }

  /** Run a pass after the vault has been quiet for a moment. */
  schedule(ms = DEBOUNCE_MS): void {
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
    this.deps.store.save(manifest);
    this.schedule();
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

  /** Forget everything about the current destination's session (sign-out, Keep them there). */
  reset(): void {
    this.manifest = null;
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
      this.manifest = parseManifest(this.deps.store.load(), dest.key);
    }
    return this.manifest;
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
    const dest = this.deps.destination();
    const vaultId = this.deps.vaultId();
    if (!dest || !vaultId) {
      if (this.deps.signedOut()) this.block("signed_out");
      else this.publish({ kind: "not_set_up" });
      return;
    }
    if (this.paused) {
      this.publish({ kind: "paused" });
      return;
    }
    if (!this.deps.isSender()) {
      this.block("other_sender");
      return;
    }
    this.unblock("other_sender", "signed_out");

    // D16: share only in a one-person organization, checked at every start
    // and again every few hours.
    const stale = this.gate !== null && this.deps.now() - this.gate.at > GATE_TTL_MS;
    if (!this.gate || this.gate.key !== dest.key || stale) {
      let count: number | null = null;
      try {
        count = await this.deps.memberCount();
      } catch {
        count = null;
      }
      this.gate = { key: dest.key, ok: count === 1, at: this.deps.now() };
      if (count === null) {
        this.gate = null; // ask again next pass
        this.block("organization_unknown");
        return;
      }
      if (count !== 1) {
        this.block("team_organization");
        return;
      }
      this.unblock("organization_unknown", "team_organization");
    } else if (!this.gate.ok) {
      this.block("team_organization");
      return;
    }

    const manifest = this.loadManifest()!;
    const already = Object.keys(manifest.notes).length;
    try {
      const report = await reconcile(manifest, this.deps.vault, dest.memory, {
        vaultId,
        spaceUid: dest.spaceUid,
        rules: this.deps.rules(),
        sha256: this.deps.sha256,
        newId: this.deps.newId,
        now: this.deps.now,
        firstShareCap: Math.max(0, FIRST_SHARE_CAP - already),
        onProgress: (done, total) => {
          if (total > 0) this.publish({ kind: "reading", done, total });
        },
        shouldStop: () => this.paused,
      });
      this.deps.store.save(manifest);
      this.attempts = 0;
      this.offlineSince = null;
      this.unblock("out_of_credits");
      const failed = { ...this.state.failed };
      for (const path of [...report.sent, ...report.removed]) delete failed[path];
      Object.assign(failed, report.failed);
      const skippedSecrets = Object.values(report.skipped).filter((r: Ineligible) => r === "secret").length;
      const extra = { failed, skippedSecrets, readCount: Object.keys(manifest.notes).length };
      if (report.stopped || this.paused) this.publish({ kind: "paused" }, extra);
      else if (Object.keys(failed).length > 0 || this.state.blockers.length > 0) this.publish({ kind: "needs_you" }, extra);
      else this.publish({ kind: "up_to_date" }, extra);
    } catch (error) {
      // Whatever was done before the error is kept, pending removals included.
      this.deps.store.save(manifest);
      if (!(error instanceof FatalSyncError)) throw error;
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

export function statusText(status: Status): string {
  if (status.kind === "reading") return `MindGraph · reading ${status.done} of ${status.total}`;
  return STATUS_TEXT[status.kind];
}
