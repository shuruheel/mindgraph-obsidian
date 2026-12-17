import { describe, expect, it, test } from "vitest";
import { NOTE_ITEMS_MAX, fromThisNote, isRelatedItem, passageFor, type GraphNode, type GraphPort, type Item } from "./related";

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

describe("From this note and conflicts (D8)", () => {
  const item = (uid: string, type = "Claim"): Item => ({ uid, title: uid, type, text: `${uid} text` });

  test("passages, then their items 32 handles a call, then contradictions; at most 100 and 5", async () => {
    const calls: { handles: string[]; relations: string[]; direction: string }[] = [];
    const chunks = Array.from({ length: 40 }, (_, i) => item(`c${i}`, "Chunk"));
    const graph: GraphPort = {
      async follow(handles, relations, direction) {
        calls.push({ handles, relations, direction });
        if (relations[0] === "CHUNK_OF") return chunks;
        if (relations[0] === "EXTRACTED_FROM") return handles.flatMap((h) => [item(`${h}-a`), item(`${h}-b`), item(h, "Chunk")]);
        return handles.slice(0, 3).map((h) => item(`not-${h}`));
      },
    };
    const res = await fromThisNote(graph, "doc1");
    expect(calls[0]).toEqual({ handles: ["doc1"], relations: ["CHUNK_OF"], direction: "in" });
    expect(calls[1].handles).toHaveLength(32);
    expect(res.items).toHaveLength(80); // 40 passages, 2 items each
    expect(res.more).toBe(false);
    expect(res.items.every((i) => i.type !== "Chunk")).toBe(true);
    expect(res.conflicts).toHaveLength(5);
    expect(calls.filter((c) => c.relations[0] === "CONTRADICTS").every((c) => c.direction === "both")).toBe(true);
  });

  test("more than 100 items stops at 100 and says there are more", async () => {
    const graph: GraphPort = {
      async follow(handles, relations) {
        if (relations[0] === "CHUNK_OF") return Array.from({ length: 64 }, (_, i) => item(`c${i}`, "Chunk"));
        if (relations[0] === "EXTRACTED_FROM") return handles.flatMap((h) => [item(`${h}-a`), item(`${h}-b`)]);
        return [];
      },
    };
    const res = await fromThisNote(graph, "doc1");
    expect(res.items).toHaveLength(NOTE_ITEMS_MAX);
    expect(res.more).toBe(true);
  });

  test("an item opens at the first source this vault knows, with its quote", () => {
    const sources = [
      { document_uid: "elsewhere", title: "Other", quote: "x" },
      { document_uid: "doc1", title: "Acme call", quote: "annual billing" },
    ];
    expect(passageFor(sources, (uid) => (uid === "doc1" ? "Projects/Acme call.md" : undefined))).toEqual({
      path: "Projects/Acme call.md",
      quote: "annual billing",
    });
    expect(passageFor(sources, () => undefined)).toBeUndefined();
  });
});
