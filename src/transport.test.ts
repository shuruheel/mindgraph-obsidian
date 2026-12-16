import { describe, expect, test, vi } from "vitest";
import { requestUrlFetch } from "./transport";

const ok = (status: number, body: string) => ({
  status,
  headers: { "content-type": "application/json" },
  arrayBuffer: new TextEncoder().encode(body).buffer as ArrayBuffer,
});

describe("requestUrlFetch", () => {
  test("maps method, headers and body, and returns a Response", async () => {
    const requestUrl = vi.fn().mockResolvedValue(ok(201, '{"uid":"n1"}'));
    const fetch = requestUrlFetch(requestUrl);
    const res = await fetch("https://mg.example/memory/remember", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer t" },
      body: '{"text":"x"}',
    });
    expect(requestUrl).toHaveBeenCalledWith({
      url: "https://mg.example/memory/remember",
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer t" },
      body: '{"text":"x"}',
      contentType: "application/json",
      throw: false,
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ uid: "n1" });
  });
  test("error statuses are returned, not thrown", async () => {
    const fetch = requestUrlFetch(vi.fn().mockResolvedValue(ok(402, '{"error":"insufficient credits"}')));
    const res = await fetch("https://mg.example/ingest/document", { method: "POST" });
    expect(res.status).toBe(402);
  });
  test("204 has no body", async () => {
    const fetch = requestUrlFetch(vi.fn().mockResolvedValue(ok(204, "")));
    expect((await fetch("https://mg.example/x")).status).toBe(204);
  });
  test("an aborted signal rejects even though requestUrl cannot stop", async () => {
    let finish!: (v: unknown) => void;
    const requestUrl = vi.fn().mockReturnValue(new Promise((r) => (finish = r)));
    const fetch = requestUrlFetch(requestUrl);
    const controller = new AbortController();
    const pending = fetch("https://mg.example/slow", { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toBeDefined();
    finish(ok(200, "{}"));
  });
});
