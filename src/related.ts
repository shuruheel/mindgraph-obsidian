/**
 * Which search results the Related panel (S4) shows. Kept free of Obsidian
 * imports so it can be tested on its own.
 */

import type { RetrieveContextResponse } from "mindgraph";

export type GraphNode = RetrieveContextResponse["graph"]["nodes"][number];

/** A string field from the node or its props; "" when absent. */
export function text(node: GraphNode, key: string): string {
  const direct = (node as Record<string, unknown>)[key];
  if (typeof direct === "string") return direct;
  const props = (node as { props?: Record<string, unknown> }).props;
  const value = props?.[key];
  return typeof value === "string" ? value : "";
}

/**
 * Spaces and items with no text are left out. The org's graph also holds
 * records other tools keep (repositories, workspaces, file paths) that are a
 * bare name; listed as "related" they crowd out notes, lessons and claims.
 */
export function isRelatedItem(node: GraphNode): boolean {
  if (text(node, "node_type") === "Space") return false;
  return (text(node, "content") || text(node, "summary")).trim().length > 0;
}

/** A graph item the panel lists, as `navigate` returns it. */
export interface Item {
  uid: string;
  title: string;
  type: string;
  text: string;
}

/** The graph reads the panel makes for a Full note (spec D8). */
export interface GraphPort {
  follow(handles: string[], relations: string[], direction: "in" | "out" | "both", limit: number): Promise<Item[]>;
}

/** Handles per `follow` call, as the server allows. */
export const FOLLOW_BATCH = 32;
/** "From this note" shows at most this many items, then "+ more" (D8). */
export const NOTE_ITEMS_MAX = 100;
/** Conflicts shown at most (D8). */
export const CONFLICTS_MAX = 5;

const isPassage = (item: Item) => item.type === "Chunk" || item.type === "Document";

/**
 * What MindGraph took from a Full note and what contradicts it (D8): the
 * Document's passages, the items extracted from them (32 handles a call, at
 * most 100), then items linked to those by Contradicts in either direction.
 */
export async function fromThisNote(
  graph: GraphPort,
  documentUid: string,
): Promise<{ items: Item[]; more: boolean; conflicts: Item[] }> {
  const chunks = (await graph.follow([documentUid], ["CHUNK_OF"], "in", 50)).filter((c) => c.type === "Chunk");
  const items: Item[] = [];
  const seen = new Set<string>();
  let more = false;
  for (let i = 0; i < chunks.length && !more; i += FOLLOW_BATCH) {
    const batch = chunks.slice(i, i + FOLLOW_BATCH).map((c) => c.uid);
    for (const item of await graph.follow(batch, ["EXTRACTED_FROM"], "in", 50)) {
      if (isPassage(item) || seen.has(item.uid)) continue;
      if (items.length === NOTE_ITEMS_MAX) {
        more = true;
        break;
      }
      seen.add(item.uid);
      items.push(item);
    }
  }
  const conflicts: Item[] = [];
  const shown = new Set<string>();
  for (let i = 0; i < items.length && conflicts.length < CONFLICTS_MAX; i += FOLLOW_BATCH) {
    const batch = items.slice(i, i + FOLLOW_BATCH).map((it) => it.uid);
    for (const other of await graph.follow(batch, ["CONTRADICTS"], "both", CONFLICTS_MAX)) {
      if (isPassage(other) || shown.has(other.uid) || conflicts.length === CONFLICTS_MAX) continue;
      shown.add(other.uid);
      conflicts.push(other);
    }
  }
  return { items, more, conflicts };
}

/** The place to open for an item: the first source passage in a note this vault knows. */
export function passageFor(
  sources: { document_uid: string; quote?: string; title: string }[],
  pathOf: (documentUid: string, title: string) => string | undefined,
): { path: string; quote?: string } | undefined {
  for (const source of sources) {
    const path = pathOf(source.document_uid, source.title);
    if (path) return { path, quote: source.quote };
  }
  return undefined;
}
