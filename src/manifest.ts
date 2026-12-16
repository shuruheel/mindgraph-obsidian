/**
 * What this device has sent (spec D4, D7). Kept in Obsidian's device-local
 * storage, never in the vault or data.json: a non-sending device must not
 * overwrite it, and it must not travel with a copied vault.
 */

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
  /** File modification time when last read, to skip unchanged files cheaply. */
  mtime: number;
  readAt: number;
}

export interface PendingForget {
  customId: string;
  /** Server URL and organization the item was sent to (spec D7). */
  destination: string;
}

export interface Manifest {
  v: 1;
  destination: string;
  notes: Record<string, NoteRecord>;
  pending: PendingForget[];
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
      return { v: 1, destination, notes: {}, pending: m.pending };
    }
    return m;
  }
  return emptyManifest(destination);
}
