/**
 * Search only sync (spec D5, D7, D15): compare the vault with what this device
 * sent and send or remove the differences. Pure orchestration over injected
 * ports, so it is tested without Obsidian or a server.
 */

import type { Manifest, NoteRecord } from "./manifest";
import { eligibility, placement, stripFrontmatter, type EligibilityRules, type Ineligible } from "./privacy";
import { splitIntoSections } from "./sections";

export interface VaultFile {
  path: string;
  title: string;
  mtime: number;
}

export interface VaultPort {
  files(): VaultFile[];
  read(path: string): Promise<string>;
}

export interface RememberInput {
  text: string;
  custom_id: string;
  label: string;
  space_uid: string;
}

export interface MemoryPort {
  /** Resolves with the node uid, when the server returns one. */
  remember(input: RememberInput): Promise<string | void>;
  /** Resolves when the item is gone, including when it was already gone. */
  forget(customId: string): Promise<void>;
}

export interface SyncOptions {
  vaultId: string;
  spaceUid: string;
  rules: EligibilityRules;
  sha256(text: string): Promise<string>;
  newId(): string;
  now(): number;
  /** Most new notes this pass sends (spec D15): the newest are sent first. */
  firstShareCap?: number;
  /** Called as notes are read: `done` of `total` changed notes. */
  onProgress?(done: number, total: number): void;
  /** Pause (D15): checked before each note; stops within one request. */
  shouldStop?(): boolean;
  /**
   * Send new and changed notes (step 3). False while sending is blocked (a
   * team organization, an unknown member count, Pause): removals still run,
   * because taking notes back matters most exactly then.
   */
  send?: boolean;
  /**
   * Note ids handed out but not yet in a saved manifest. A new note's id is
   * written here before its first section is sent, so a crash before the next
   * save re-sends under the same ids instead of leaving copies nothing tracks.
   */
  journal?: Journal;
  /** Called after each note, so the caller can save progress (throttled). */
  checkpoint?(): void;
}

export interface JournalEntry {
  noteId: string;
  /** The custom_ids that may have been sent for it. */
  ids: string[];
}

export interface Journal {
  recall(path: string): JournalEntry | undefined;
  add(path: string, entry: JournalEntry): void;
  /** Every entry, to clean up after the manifest is saved. */
  entries(): [string, JournalEntry][];
}

export interface SyncReport {
  sent: string[];
  removed: string[];
  skipped: Record<string, Ineligible>;
  failed: Record<string, string>;
  /** Notes not sent this pass because of the first-share cap. */
  deferred: number;
  /** The pass stopped early because of a pause. */
  stopped: boolean;
  /** Items MindGraph merged into another item: forgetting by id is refused. */
  mergedAway: number;
}

export class FatalSyncError extends Error {
  constructor(
    message: string,
    readonly kind: "signed_out" | "out_of_credits" | "unreachable" | "busy",
  ) {
    super(message);
  }
}

export function customId(vaultId: string, noteId: string, index: number): string {
  return `obsidian:${vaultId}:${noteId}#${index}`;
}

/** Classify a thrown error: fatal ones stop the pass, others fail one note. */
export function classify(error: unknown): FatalSyncError | string {
  const e = error as { status?: number; code?: string; message?: string };
  if (e?.status === 401) return new FatalSyncError("signed out", "signed_out");
  if (e?.status === 402) return new FatalSyncError("out of credits", "out_of_credits");
  if (e?.status === 429) return new FatalSyncError("busy", "busy");
  if (e?.status === 0 || (e?.status !== undefined && e.status >= 500)) {
    return new FatalSyncError("unreachable", "unreachable");
  }
  return e?.code ?? e?.message ?? "error";
}

export async function reconcile(
  manifest: Manifest,
  vault: VaultPort,
  memory: MemoryPort,
  opts: SyncOptions,
): Promise<SyncReport> {
  const report: SyncReport = { sent: [], removed: [], skipped: {}, failed: {}, deferred: 0, stopped: false, mergedAway: 0 };
  const merged = () => report.mergedAway++;

  // 1. Pending removals first (spec D7), only against this destination.
  await flushPending(manifest, memory, merged);

  const byPath = new Map(vault.files().map((f) => [f.path, f]));
  const queueForget = (ids: string[]) => {
    for (const id of ids) {
      if (!manifest.pending.some((p) => p.customId === id && p.destination === manifest.destination)) {
        manifest.pending.push({ customId: id, destination: manifest.destination });
      }
    }
  };
  const read = async (path: string): Promise<string | null> => {
    try {
      return await vault.read(path);
    } catch {
      return null; // deleted or moved since the listing; the next pass sees it
    }
  };

  // 2. Notes sent before that are gone, moved out, or no longer eligible.
  for (const [path, record] of Object.entries(manifest.notes)) {
    const file = byPath.get(path);
    let reason: Ineligible | "deleted" | null = null;
    if (!file) reason = "deleted";
    else {
      // Private and secret checks depend on the text, which cannot have
      // changed while the modification time is the same: skip the read.
      let check: ReturnType<typeof placement> | ReturnType<typeof eligibility>;
      if (file.mtime === record.mtime) check = placement(path, opts.rules);
      else {
        const text = await read(path);
        if (text === null) continue;
        check = eligibility({ path, title: file.title, text }, opts.rules);
      }
      if (!check.ok) reason = check.reason;
      else if (check.folder.level !== record.level) reason = "not_shared"; // level changed: old form goes
    }
    if (reason) {
      queueForget(record.sections);
      delete manifest.notes[path];
      report.removed.push(path);
    }
  }
  // Ids a crash left behind for notes that are no longer eligible go too.
  for (const [path, entry] of opts.journal?.entries() ?? []) {
    if (manifest.notes[path]?.noteId === entry.noteId) continue;
    const file = byPath.get(path);
    const placed = file ? placement(path, opts.rules) : null;
    if (!placed?.ok) queueForget(entry.ids);
  }
  // Removals queued above run now, so a private note leaves at once.
  await flushPending(manifest, memory, merged);
  if (opts.send === false) return report;

  // 3. Eligible notes, newest first: send new or changed ones.
  // Never read a note outside the shared folders (invariant 1 keeps it on
  // the device anyway; this keeps it out of memory too). Full is batch B3.
  const candidates = [...byPath.values()]
    .filter((file) => {
      const existing = manifest.notes[file.path];
      if (existing && existing.mtime === file.mtime) return false;
      const placed = placement(file.path, opts.rules);
      return placed.ok && placed.folder.level === "search";
    })
    .sort((a, b) => b.mtime - a.mtime);
  let budget = opts.firstShareCap ?? Number.POSITIVE_INFINITY;
  let done = 0;
  opts.onProgress?.(0, candidates.length);
  for (const file of candidates) {
    if (opts.shouldStop?.()) {
      report.stopped = true;
      break;
    }
    opts.onProgress?.(done++, candidates.length);
    const existing = manifest.notes[file.path];
    const text = await read(file.path);
    if (text === null) continue;
    const check = eligibility({ path: file.path, title: file.title, text }, opts.rules);
    if (!check.ok) {
      if (check.reason !== "not_shared" && check.reason !== "not_markdown") {
        report.skipped[file.path] = check.reason;
      }
      continue;
    }
    if (check.folder.level !== "search") continue; // Full is batch B3.
    const body = stripFrontmatter(text);
    const sha = await opts.sha256(body);
    if (existing && existing.sha256 === sha) {
      existing.mtime = file.mtime;
      continue;
    }
    if (!existing) {
      if (budget <= 0) {
        report.deferred++;
        continue;
      }
      budget--;
    }
    const record: NoteRecord = existing ?? {
      noteId: opts.journal?.recall(file.path)?.noteId ?? opts.newId(),
      path: file.path,
      level: "search",
      sha256: "",
      sections: [],
      mtime: 0,
      readAt: 0,
    };
    const sections = splitIntoSections(body);
    const ids = sections.map((_, i) => customId(opts.vaultId, record.noteId, i));
    const tried = [...new Set([...record.sections, ...ids])];
    if (!existing) opts.journal?.add(file.path, { noteId: record.noteId, ids: tried });
    // Section hashes cover the label too: a rename changes every label (D5).
    const labels = sections.map((section, i) =>
      i === 0 || !section.heading ? file.title : `${file.title} · ${section.heading}`,
    );
    const shas = await Promise.all(sections.map((section, i) => opts.sha256(`${labels[i]}\n${section.text}`)));
    const uids: string[] = [];
    // A failure keeps every id that may have been sent, so a retry reuses
    // them and a removal reaches them all. Written only if the record is
    // still this note's: a rename during the send moved it.
    const keepTried = () => {
      if (existing && manifest.notes[file.path] !== existing) return;
      manifest.notes[file.path] = { ...record, path: file.path, sha256: "", sections: tried, sectionShas: [], uids: [], mtime: 0 };
    };
    try {
      for (let i = 0; i < sections.length; i++) {
        const same = record.sections[i] === ids[i] && record.sectionShas?.[i] === shas[i] && record.uids?.[i];
        if (same) {
          uids.push(record.uids![i]);
          continue;
        }
        // No props: the server keeps only its own fields on a memory, so the
        // link back to the note is the custom_id and the returned uid.
        const uid = await memory.remember({ text: sections[i].text, custom_id: ids[i], label: labels[i], space_uid: opts.spaceUid });
        uids.push(typeof uid === "string" ? uid : "");
      }
    } catch (error) {
      keepTried();
      const c = classify(error);
      if (c instanceof FatalSyncError) throw c;
      report.failed[file.path] = c;
      opts.checkpoint?.();
      continue;
    }
    if (existing && manifest.notes[file.path] !== existing) continue; // renamed meanwhile: re-sent next pass
    // Sections that no longer exist are removed.
    queueForget(record.sections.filter((id) => !ids.includes(id)));
    manifest.notes[file.path] = {
      ...record,
      path: file.path,
      sha256: sha,
      sections: ids,
      sectionShas: shas,
      uids,
      mtime: file.mtime,
      readAt: opts.now(),
    };
    report.sent.push(file.path);
    opts.checkpoint?.();
  }
  await flushPending(manifest, memory, merged);
  return report;
}

/**
 * Run this destination's pending removals; keep the others untouched (a 404
 * from one server never clears a removal owed to another, spec D7). A fatal
 * error stops and leaves every unfinished removal pending. An item merged
 * into another is refused for good: it is dropped and counted.
 */
async function flushPending(manifest: Manifest, memory: MemoryPort, onMerged: () => void): Promise<void> {
  const remaining = [];
  const pending = manifest.pending;
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    if (item.destination !== manifest.destination) {
      remaining.push(item);
      continue;
    }
    try {
      await memory.forget(item.customId);
    } catch (error) {
      if ((error as { code?: string })?.code === "merged") {
        onMerged();
        continue;
      }
      const c = classify(error);
      remaining.push(item);
      if (c instanceof FatalSyncError) {
        manifest.pending = [...remaining, ...pending.slice(i + 1)];
        throw c;
      }
    }
  }
  manifest.pending = remaining;
}

/**
 * Obsidian reported a rename: keep the note's ids (spec D5) and mark it for
 * re-sending so its path property follows. Moving out of shared folders is
 * caught by the next reconcile as a removal.
 */
export function renameNote(manifest: Manifest, oldPath: string, newPath: string): void {
  const record = manifest.notes[oldPath];
  if (!record) return;
  delete manifest.notes[oldPath];
  manifest.notes[newPath] = { ...record, path: newPath, mtime: 0, sha256: "" };
}
