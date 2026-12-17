/**
 * What this device has sent (spec D4, D7). Kept in Obsidian's device-local
 * storage, never in the vault or data.json: a non-sending device must not
 * overwrite it, and it must not travel with a copied vault.
 */

/** One read of a Full note (spec D6): a Document and the job reading it. */
export interface FullVersion {
  /** The Document's uid. */
  uid: string;
  /** SHA-256 of the body sent. */
  sha256: string;
  /** The reading job; "" when MindGraph reused an identical Document. */
  jobId: string;
  state: "reading" | "ready";
  at: number;
}

export interface NoteRecord {
  /** Stable id for the note, kept across renames (spec D5). */
  noteId: string;
  /** Path when last sent. */
  path: string;
  level: "search" | "full";
  /** SHA-256 of the sent body (frontmatter stripped). */
  sha256: string;
  /** custom_ids of the remembered sections, in order (Search only). */
  sections: string[];
  /** Node uids the server returned for those sections, so the panel can map a
   * result back to its note (the server keeps no caller props on memories). */
  uids?: string[];
  /** SHA-256 of each section's label and text as sent; an unchanged section
   * is not sent again. */
  sectionShas?: string[];
  /** Full: the note's Documents, the ready version and at most one being
   * read. Older versions are removed once the newer one is read. */
  documents?: FullVersion[];
  /** Full: the last read failed and the note kept its previous version (D6). */
  couldntRead?: boolean;
  /** Full: the reader asked to try again; the next pass reads it at once. */
  retry?: boolean;
  /** File modification time when last read, to skip unchanged files cheaply. */
  mtime: number;
  readAt: number;
}

export interface PendingForget {
  /** The remembered item's custom_id; `document:{uid}` for a Document. */
  customId: string;
  /** Server URL and organization the item was sent to (spec D7). */
  destination: string;
  /** A Full Document to delete. A removal that arrives while its job runs
   * waits until the job settles (D7). */
  document?: { uid: string; jobId?: string };
}

export interface Manifest {
  v: 1;
  destination: string;
  notes: Record<string, NoteRecord>;
  pending: PendingForget[];
  /** Documents this vault created at this destination: the only ones it ever
   * deletes, and only when no note still uses them (D6). */
  createdDocs?: string[];
}

export function emptyManifest(destination: string): Manifest {
  return { v: 1, destination, notes: {}, pending: [] };
}

export function parseManifest(raw: unknown, destination: string): Manifest {
  if (
    raw &&
    typeof raw === "object" &&
    (raw as Manifest).v === 1 &&
    typeof (raw as Manifest).destination === "string" &&
    (raw as Manifest).notes &&
    Array.isArray((raw as Manifest).pending)
  ) {
    const m = raw as Manifest;
    // A manifest for another destination is kept only for its pending
    // removals; nothing else in it applies here.
    if (m.destination !== destination) {
      return { v: 1, destination, notes: {}, pending: m.pending, createdDocs: m.createdDocs };
    }
    return m;
  }
  return emptyManifest(destination);
}
