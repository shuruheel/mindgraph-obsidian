import { describe, expect, test } from "vitest";
import { about, cloudFullCredits, costLine, requestBytes } from "./estimate";

describe("estimate (spec D13)", () => {
  test("2 credits a started page of 3,000 request bytes, at least one page a note", () => {
    expect(cloudFullCredits([])).toBe(0);
    expect(cloudFullCredits([10])).toBe(2);
    expect(cloudFullCredits([3000])).toBe(2);
    expect(cloudFullCredits([3001])).toBe(4);
    expect(cloudFullCredits([10, 6001])).toBe(2 + 6);
  });

  test("the request is measured as sent, in UTF-8 bytes", () => {
    const input = { content: "é", title: "t", source_uri: "obsidian://v/n", space_uid: "s" };
    expect(requestBytes(input)).toBe(new TextEncoder().encode(JSON.stringify(input)).length);
    expect(requestBytes({ ...input, content: "éé" }) - requestBytes(input)).toBe(2);
  });

  test("cost lines: about two figures on Cloud, free for Search only, none for another server", () => {
    expect(about(38)).toBe("38");
    expect(about(9184)).toBe("9,200");
    expect(about(123456)).toBe("120,000");
    expect(costLine("cloud", "full", 9184)).toBe("Uses about 9,200 credits once; edits use more.");
    expect(costLine("cloud", "search", 9184)).toBe("Free.");
    expect(costLine("server", "full", 9184)).toBeNull();
  });
});
