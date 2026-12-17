/**
 * Sync (spec D5–D7, D15): compare the vault with what this device sent and
 * send or remove the differences, as Search only sections or Full Documents.
 * Pure orchestration over injected ports, so it is tested without Obsidian or
 * a server.
 */

import type { FullVersion, Manifest, NoteRecord } from "./manifest";
import { eligibility, placement, stripFrontmatter, type EligibilityRules, type Ineligible, type SharedFolder } from "./privacy";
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

export interface DocumentInput {
  content: string;
  title: string;
  source_uri: string;
  content_type?: string;
  space_uid: string;
}

export type ReadState = "running" | "done" | "failed";

/** Full (spec D6): one Document per read of a note. */
export interface DocumentPort {
  /** The Document's uid and the job reading it ("" when an identical
   * Document was reused and nothing is read). */
  ingest(input: DocumentInput): Promise<{ uid: string; jobId: string }>;
  /** Where a job stands; "unknown" once the server has forgotten it (it
   * keeps finished jobs a day, and a restart loses them). */
  job(jobId: string): Promise<ReadState | "unknown">;
  /** A Document's address and how its read stands; null when it is gone. */
  describe(uid: string): Promise<{ sourceUri: string; state: ReadState } | null>;
  /** Resolves when the Document is gone, including when it was already gone. */
  remove(uid: string): Promise<void>;
  /** Uids of live Documents whose source_uri starts with `prefix`. */
  list(prefix: string): Promise<string[]>;
}

/** An edited Full note is read again once it has been quiet this long (D6). */
export const FULL_QUIET_MS = 30 * 60_000;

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
  /** Called after each note, so the caller can save progress (throttled);
   * `now` saves at once, after a Document was created. */
  checkpoint?(now?: boolean): void;
  /** Full folders are read only when this port is given. */
  documents?: DocumentPort;
  /** Quiet period before an edited Full note is read again. */
  quietMs?: number;
}

export interface JournalEntry {
  noteId: string;
  /** The custom_ids that may have been sent for it. */
  ids: string[];
  /** A Full Document may have been created for it (found again by source_uri). */
  document?: boolean;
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
  /** Full notes whose new version is still being read. */
  reading: number;
  /** Full notes whose last read failed (they keep their previous version). */
  couldntRead: string[];
  /** When the next edited Full note becomes quiet enough to read. */
  nextAt: number | null;
  /** Document removals waiting for a read to settle (they are polled too). */
  waiting: number;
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

/** A Full note's Document address (spec D6): stable across renames. */
export function sourceUri(vaultId: string, noteId: string): string {
  return `obsidian://${vaultId}/${noteId}`;
}

const CONTENT_TYPE: Record<NonNullable<SharedFolder["kind"]>, string | undefined> = {
  notes: undefined,
  meeting_notes: "meeting_notes",
  journal: "journal",
};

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
  const report: SyncReport = {
    sent: [],
    removed: [],
    skipped: {},
    failed: {},
    deferred: 0,
    stopped: false,
    mergedAway: 0,
    reading: 0,
    couldntRead: [],
    nextAt: null,
    waiting: 0,
  };
  const docs = opts.documents;
  const flush = async () => {
    report.waiting = await flushPending(manifest, memory, docs, () => report.mergedAway++);
  };

  // 1. Pending removals first (spec D7), only against this destination.
  await flush();

  const byPath = new Map(vault.files().map((f) => [f.path, f]));
  const queueForget = (ids: string[]) => {
    for (const id of ids) {
      if (!manifest.pending.some((p) => p.customId === id && p.destination === manifest.destination)) {
        manifest.pending.push({ customId: id, destination: manifest.destination });
      }
    }
  };
  // A Document is deleted only once no note uses it and only if this vault
  // created it (D6); a removal during a read waits for the job (D7).
  const queueRemove = (version: Pick<FullVersion, "uid" | "jobId" | "state">) => {
    const id = `document:${version.uid}`;
    if (manifest.pending.some((p) => p.customId === id && p.destination === manifest.destination)) return;
    const jobId = version.state === "reading" ? version.jobId : undefined;
    manifest.pending.push({ customId: id, destination: manifest.destination, document: { uid: version.uid, jobId } });
  };
  const created = (uid: string) => {
    manifest.createdDocs = [...new Set([...(manifest.createdDocs ?? []), uid])];
  };
  // Every Document at a note's address that the note doesn't keep: left by a
  // response that never arrived. They are this vault's (the address says so).
  const sweep = async (noteId: string, keep: string[]) => {
    if (!docs) return;
    for (const uid of await docs.list(sourceUri(opts.vaultId, noteId))) {
      if (keep.includes(uid)) continue;
      created(uid);
      queueRemove({ uid, jobId: "", state: "ready" });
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
      for (const version of record.documents ?? []) queueRemove(version);
      if (record.level === "full") {
        try {
          await sweep(record.noteId, []);
        } catch (error) {
          const c = classify(error);
          if (c instanceof FatalSyncError) throw c;
        }
      }
      delete manifest.notes[path];
      report.removed.push(path);
    }
  }
  // Ids a crash left behind for notes that are no longer eligible go too. A
  // Document's uid was never recorded, so it is found by its source_uri.
  for (const [path, entry] of opts.journal?.entries() ?? []) {
    if (manifest.notes[path]?.noteId === entry.noteId) continue;
    const file = byPath.get(path);
    // A note still in a shared folder may have become private or look like a
    // secret: only the full check (it reads the few journaled notes) says.
    let eligible = false;
    if (file && placement(path, opts.rules).ok) {
      const text = await read(path);
      eligible = text !== null && eligibility({ path, title: file.title, text }, opts.rules).ok;
    }
    if (eligible) continue;
    queueForget(entry.ids);
    if (entry.document && docs) {
      try {
        await sweep(entry.noteId, []);
        entry.document = false;
      } catch (error) {
        const c = classify(error);
        if (c instanceof FatalSyncError) throw c;
      }
    }
  }

  // Full reads that finished: the new version replaces the old ones; a failed
  // or partial one is removed and the note keeps its previous version (D6).
  if (docs) {
    for (const [path, record] of Object.entries(manifest.notes)) {
      for (const version of record.documents?.filter((v) => v.state === "reading") ?? []) {
        let state: ReadState;
        try {
          state = await readState(docs, version.uid, version.jobId);
        } catch (error) {
          const c = classify(error);
          if (c instanceof FatalSyncError) throw c;
          report.reading++;
          continue;
        }
        if (state === "running") {
          report.reading++;
          continue;
        }
        const others = record.documents!.filter((v) => v !== version);
        if (state === "done") {
          for (const old of others) if (old.uid !== version.uid) queueRemove(old);
          record.documents = [{ ...version, state: "ready" }];
          record.couldntRead = false;
        } else {
          if (!others.some((v) => v.uid === version.uid)) queueRemove({ ...version, state: "ready" });
          record.documents = others;
          record.couldntRead = true;
          report.couldntRead.push(path);
        }
      }
    }
  }
  // Removals queued above run now, so a private note leaves at once.
  await flush();
  if (opts.send === false) return report;

  // 3. Eligible notes, newest first: send new or changed ones.
  // Never read a note outside the shared folders (invariant 1 keeps it on
  // the device anyway; this keeps it out of memory too).
  const quietMs = opts.quietMs ?? FULL_QUIET_MS;
  const candidates = [...byPath.values()]
    .filter((file) => {
      const existing = manifest.notes[file.path];
      if (existing && existing.mtime === file.mtime) return false;
      const placed = placement(file.path, opts.rules);
      return placed.ok && (placed.folder.level === "search" || !!docs);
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
    const body = stripFrontmatter(text);
    const sha = await opts.sha256(body);
    if (existing && existing.sha256 === sha) {
      existing.mtime = file.mtime;
      continue;
    }
    if (check.folder.level === "full") {
      if (!docs) continue;
      if (!body.trim()) {
        // An emptied note keeps nothing in MindGraph (as Search only drops
        // its sections); a note that was never read sends nothing.
        if (existing) {
          for (const version of existing.documents ?? []) queueRemove(version);
          manifest.notes[file.path] = { ...existing, sha256: sha, documents: [], couldntRead: false, retry: false, mtime: file.mtime, readAt: opts.now() };
        }
        continue;
      }
      if (existing) {
        // One read at a time, and an edit waits until the note is quiet (D6):
        // each read of a long note is a full, paid re-extraction.
        if (existing.documents?.some((v) => v.state === "reading")) continue;
        const quietAt = file.mtime + quietMs;
        if (!existing.retry && opts.now() < quietAt) {
          report.nextAt = report.nextAt === null ? quietAt : Math.min(report.nextAt, quietAt);
          continue;
        }
      } else {
        if (budget <= 0) {
          report.deferred++;
          continue;
        }
        budget--;
      }
      const noteId = existing?.noteId ?? opts.journal?.recall(file.path)?.noteId ?? opts.newId();
      const address = sourceUri(opts.vaultId, noteId);
      if (!existing) opts.journal?.add(file.path, { noteId, ids: [], document: true });
      let answer: { uid: string; jobId: string };
      let state: ReadState;
      let ours: boolean;
      try {
        answer = await docs.ingest({
          content: body,
          title: file.title,
          source_uri: address,
          content_type: CONTENT_TYPE[check.folder.kind ?? "notes"],
          space_uid: opts.spaceUid,
        });
        if (answer.jobId) {
          state = "running";
          ours = true;
        } else {
          // A reused Document: its own status says how its read stands, and
          // its address whether this note made it (a response that never
          // arrived) or something else did (identical text elsewhere).
          const found = await docs.describe(answer.uid);
          state = found?.state ?? "failed";
          ours = found?.sourceUri === address;
        }
        if (ours) created(answer.uid);
        // Documents at this address the note doesn't keep were left by lost
        // responses, perhaps for text since changed: they go.
        await sweep(noteId, [answer.uid, ...(existing?.documents ?? []).map((v) => v.uid)]);
      } catch (error) {
        const c = classify(error);
        if (c instanceof FatalSyncError) throw c;
        report.failed[file.path] = c;
        continue;
      }
      if (existing && manifest.notes[file.path] !== existing) continue; // renamed meanwhile: the next send sweeps it
      const previous = (existing?.documents ?? []).filter((v) => v.uid !== answer.uid);
      const version: FullVersion = { uid: answer.uid, sha256: sha, jobId: answer.jobId, state: "reading", at: opts.now() };
      let documents: FullVersion[];
      let couldntRead = false;
      if (state === "done") {
        for (const old of previous) queueRemove(old);
        documents = [{ ...version, state: "ready" }];
      } else if (state === "running") {
        report.reading++;
        documents = [...previous, version];
      } else {
        // A reused Document whose read failed: the note keeps what it had.
        if (ours) queueRemove({ ...version, state: "ready" });
        documents = previous;
        couldntRead = true;
        report.couldntRead.push(file.path);
      }
      manifest.notes[file.path] = {
        noteId,
        path: file.path,
        level: "full",
        sha256: sha,
        sections: [],
        documents,
        couldntRead,
        mtime: file.mtime,
        readAt: opts.now(),
      };
      report.sent.push(file.path);
      opts.checkpoint?.(true);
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
  await flush();
  return report;
}

/** How a read stands: its job while the server knows it, else the Document. */
export async function readState(docs: DocumentPort, uid: string, jobId: string): Promise<ReadState> {
  if (jobId) {
    const state = await docs.job(jobId);
    if (state !== "unknown") return state;
  }
  return (await docs.describe(uid))?.state ?? "failed";
}

/** Whether a note on this device still uses the Document. */
function inUse(manifest: Manifest, uid: string): boolean {
  return Object.values(manifest.notes).some((r) => r.documents?.some((v) => v.uid === uid));
}

/**
 * Run this destination's pending removals; keep the others untouched (a 404
 * from one server never clears a removal owed to another, spec D7). A fatal
 * error stops and leaves every unfinished removal pending. An item merged
 * into another is refused for good: it is dropped and counted. A Document
 * still used by a note, or not created by this vault, is never deleted; one
 * whose job still runs waits.
 */
async function flushPending(
  manifest: Manifest,
  memory: MemoryPort,
  docs: DocumentPort | undefined,
  onMerged: () => void,
): Promise<number> {
  const remaining = [];
  let waiting = 0;
  const pending = manifest.pending;
  for (let i = 0; i < pending.length; i++) {
    const item = pending[i];
    if (item.destination !== manifest.destination) {
      remaining.push(item);
      continue;
    }
    try {
      if (item.document) {
        const { uid, jobId } = item.document;
        if (inUse(manifest, uid) || !manifest.createdDocs?.includes(uid)) continue;
        if (!docs) {
          remaining.push(item);
          continue;
        }
        if (jobId && (await readState(docs, uid, jobId)) === "running") {
          waiting++;
          remaining.push(item);
          continue;
        }
        await docs.remove(uid);
        manifest.createdDocs = manifest.createdDocs.filter((u) => u !== uid);
      } else await memory.forget(item.customId);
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
  return waiting;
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
  // A Search only label carries the note's name, so its sections are sent
  // again; a Full Document is found by its stable source_uri and keeps its
  // reading: a rename is not worth a paid re-extraction.
  const sha256 = record.level === "full" ? record.sha256 : "";
  manifest.notes[newPath] = { ...record, path: newPath, mtime: 0, sha256 };
}
