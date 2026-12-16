import { describe, expect, it } from "vitest";
import { isRelatedItem, type GraphNode } from "./related";

const node = (fields: Record<string, unknown>) => fields as unknown as GraphNode;

describe("isRelatedItem", () => {
  it("keeps a note's memory, a lesson and an item with only a summary", () => {
    expect(isRelatedItem(node({ uid: "a", node_type: "Observation", label: "Progress Update", props: { content: "The last couple of weeks…" } }))).toBe(true);
    expect(isRelatedItem(node({ uid: "b", node_type: "Lesson", label: "Check locations", summary: "Keep the floors separate." }))).toBe(true);
  });

  it("drops Spaces, even with text", () => {
    expect(isRelatedItem(node({ uid: "c", node_type: "Space", label: "workspace mindgraph", summary: "Workspace" }))).toBe(false);
  });

  it("drops items that are a bare name", () => {
    expect(isRelatedItem(node({ uid: "d", node_type: "Entity", label: "github.com/shuruheel/mindgraph-cloud" }))).toBe(false);
    expect(isRelatedItem(node({ uid: "e", node_type: "Entity", label: "src/lib.rs", summary: "  ", props: { content: "" } }))).toBe(false);
  });
});
