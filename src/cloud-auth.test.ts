import { createHash } from "node:crypto";
import { describe, expect, test } from "vitest";
import {
  CloudSession,
  SignedOutError,
  UnreachableError,
  agentUidFor,
  beginSignIn,
  exchangeCode,
  pkceChallenge,
  pollForCode,
  refreshTokens,
  type SessionStore,
  type TokenSet,
} from "./cloud-auth";

const jwt = (claims: Record<string, unknown>) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.y`;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

const tokens = (over: Partial<TokenSet> = {}): TokenSet => ({
  accessToken: jwt({ sub: "u1" }),
  refreshToken: "r1",
  baseUrl: "https://api.mindgraph.cloud",
  tokenEndpoint: "https://api.mindgraph.cloud/oauth/token",
  orgId: "org1",
  agentUid: "mcp:mindgraph-obsidian:u1",
  expiresAt: 0,
  ...over,
});

describe("cloud sign-in", () => {
  test("PKCE challenge is base64url SHA-256 of the verifier (checked against node:crypto)", async () => {
    for (const verifier of ["dBjftJeZ4CVP-mB92K1uhbUJU1p1r_wW1gFWFOEjXk", "a".repeat(64)]) {
      expect(await pkceChallenge(verifier)).toBe(createHash("sha256").update(verifier).digest("base64url"));
    }
  });

  test("the authorize URL names this client, its scopes and the device", async () => {
    const p = await beginSignIn({ deviceId: "d1", deviceLabel: "Obsidian · Work" });
    const url = new URL(p.authorizeUrl);
    expect(url.origin + url.pathname).toBe("https://mindgraph.cloud/dashboard/connect/device");
    expect(url.searchParams.get("client_id")).toBe("mindgraph-obsidian");
    expect(url.searchParams.get("scope")).toBe("graph:read graph:write graph:forget");
    expect(url.searchParams.get("device_id")).toBe("d1");
    expect(url.searchParams.get("state")).toBe(p.state);
  });

  test("the agent identity comes from the stamped claim, else the client and sub", () => {
    expect(agentUidFor(jwt({ sub: "u1", agent_id: "mcp:mindgraph-obsidian:u1" }))).toBe("mcp:mindgraph-obsidian:u1");
    expect(agentUidFor(jwt({ sub: "u2" }))).toBe("mcp:mindgraph-obsidian:u2");
    expect(agentUidFor("not-a-jwt")).toBeNull();
  });

  test("polling waits through pending answers and network errors, then exchanges", async () => {
    const p = await beginSignIn({ deviceId: "d1", deviceLabel: "x" });
    const answers: (() => Response)[] = [
      () => json(200, { status: "pending" }),
      () => {
        throw new Error("network");
      },
      () => json(200, { status: "authorized", state: p.state, code: "c1", org_id: "org1" }),
    ];
    const authorized = await pollForCode(p, async () => answers.shift()!(), { sleep: async () => {} });
    expect(authorized.code).toBe("c1");
    let sent = "";
    const set = await exchangeCode(p, authorized, async (_url, init) => {
      sent = String(init.body);
      return json(200, { access_token: jwt({ sub: "u1" }), refresh_token: "r1", expires_in: 3600 });
    });
    expect(new URLSearchParams(sent).get("code_verifier")).toBe(p.verifier);
    expect(set.agentUid).toBe("mcp:mindgraph-obsidian:u1");
    expect(set.orgId).toBe("org1");
  });

  test("an answer naming a host outside mindgraph.cloud is refused before any token is sent", async () => {
    const p = await beginSignIn({ deviceId: "d1", deviceLabel: "x" });
    const calls: string[] = [];
    const fetchFn = async (url: string) => {
      calls.push(url);
      return json(200, { access_token: jwt({ sub: "u1" }), refresh_token: "r1" });
    };
    for (const bad of ["https://mindgraph.cloud.evil.example", "https://evilmindgraph.cloud", "http://api.mindgraph.cloud"]) {
      await expect(exchangeCode(p, { code: "c", apiBaseUrl: bad }, fetchFn)).rejects.toMatchObject({ kind: "exchange" });
      await expect(exchangeCode(p, { code: "c", tokenEndpoint: `${bad}/oauth/token` }, fetchFn)).rejects.toMatchObject({
        kind: "exchange",
      });
    }
    expect(calls).toEqual([]);
    // A token answer cannot move the session either.
    await expect(
      exchangeCode(p, { code: "c" }, async () =>
        json(200, { access_token: jwt({ sub: "u1" }), api_base_url: "https://elsewhere.example" }),
      ),
    ).rejects.toMatchObject({ kind: "exchange" });
    const ok = await exchangeCode(p, { code: "c", apiBaseUrl: "https://api.mindgraph.cloud" }, fetchFn);
    expect(ok.baseUrl).toBe("https://api.mindgraph.cloud");
  });

  test("polling stops on denied, expired and a state mismatch", async () => {
    const p = await beginSignIn({ deviceId: "d1", deviceLabel: "x" });
    for (const [body, kind] of [
      [{ status: "denied" }, "denied"],
      [{ status: "expired" }, "expired"],
      [{ status: "authorized", state: "other", code: "c" }, "mismatch"],
    ] as const) {
      await expect(pollForCode(p, async () => json(200, body), { sleep: async () => {} })).rejects.toMatchObject({ kind });
    }
  });

  test("a refused refresh signs out; an unavailable server keeps the tokens", async () => {
    await expect(refreshTokens(tokens(), async () => json(400, { error: "invalid_grant" }))).rejects.toBeInstanceOf(SignedOutError);
    await expect(refreshTokens(tokens(), async () => json(503, {}))).rejects.toBeInstanceOf(UnreachableError);
    await expect(refreshTokens(tokens(), async () => new Response("<html>", { status: 400 }))).rejects.toBeInstanceOf(UnreachableError);
  });

  test("a lost refresh answer is sent once more", async () => {
    let calls = 0;
    const next = await refreshTokens(tokens(), async () => {
      if (calls++ === 0) throw new Error("socket hang up");
      return json(200, { access_token: jwt({ sub: "u1" }), refresh_token: "r2", expires_in: 60 });
    });
    expect(calls).toBe(2);
    expect(next.refreshToken).toBe("r2");
  });

  test("the session refreshes once for concurrent callers and clears on sign-out", async () => {
    let saved: TokenSet | null = tokens();
    const store: SessionStore = { load: () => saved, save: (t) => (saved = t), clear: () => (saved = null) };
    let refreshes = 0;
    const session = new CloudSession(store, async () => {
      refreshes++;
      return json(200, { access_token: jwt({ sub: "u1" }), refresh_token: "r2", expires_in: 3600 });
    }, () => {});
    await Promise.all([session.accessToken(), session.accessToken(), session.accessToken()]);
    expect(refreshes).toBe(1);
    expect(saved!.refreshToken).toBe("r2");

    let signedOut = "";
    const gone = new CloudSession(store, async () => json(400, { error: "invalid_grant" }), (r) => (signedOut = r));
    await expect(gone.accessToken(true)).rejects.toBeInstanceOf(SignedOutError);
    expect(signedOut).toBe("invalid_grant");
    expect(saved).toBeNull();
  });
});
