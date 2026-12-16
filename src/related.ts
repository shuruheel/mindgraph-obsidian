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
  return typeof props?.[key] === "string" ? (props[key] as string) : "";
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
