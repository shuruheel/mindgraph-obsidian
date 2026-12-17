/**
 * MindGraph Cloud sign-in (spec D3): the device grant the MCP's
 * `browser-connect.ts` uses, with Web Crypto PKCE so it runs on every
 * platform Obsidian does. The browser confirms at the dashboard; the plugin
 * polls for the code and exchanges it. No Node APIs.
 */

export const CLIENT_ID = "mindgraph-obsidian";
export const CLOUD_DASHBOARD = "https://mindgraph.cloud";
export const CLOUD_API = "https://api.mindgraph.cloud";
export const SCOPES = ["graph:read", "graph:write", "graph:forget"] as const;

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Non-secret half of a session, kept in device local storage. */
export interface SessionInfo {
  baseUrl: string;
  tokenEndpoint: string;
  orgId: string | null;
  /** The token's agent identity, `mcp:mindgraph-obsidian:<sub>`. */
  agentUid: string;
  expiresAt: number;
}

export interface TokenSet extends SessionInfo {
  accessToken: string;
  refreshToken: string | null;
}

export class SignInError extends Error {
  constructor(
    message: string,
    /** expired | denied | claimed | timeout | mismatch | exchange | cancelled */
    readonly kind: string,
  ) {
    super(message);
  }
}

/** The refresh token was refused: the reader must sign in again (D14). */
export class SignedOutError extends Error {
  constructor(readonly reason: string) {
    super("signed out");
  }
}

/** MindGraph could not be reached; tokens are kept (D14). */
export class UnreachableError extends Error {}

function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64url(new Uint8Array(digest));
}

/** Claims from a JWT payload, unverified: used only to name our own Space. */
export function jwtClaims(token: string): Record<string, unknown> {
  const part = token.split(".")[1];
  if (!part) return {};
  try {
    const binary = atob(part.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(part.length / 4) * 4, "="));
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The agent identity Cloud gives this token: the stamped `agent_id` claim,
 * else `mcp:{client}:{sub}` (cloud `auth.rs`, `device_agent_uid`). Writes into
 * any other agent's personal Space are refused.
 */
export function agentUidFor(accessToken: string): string | null {
  const claims = jwtClaims(accessToken);
  if (typeof claims.agent_id === "string" && claims.agent_id) return claims.agent_id;
  if (typeof claims.sub === "string" && claims.sub) return `mcp:${CLIENT_ID}:${claims.sub}`;
  return null;
}

export function personalSpaceUid(agentUid: string): string {
  return `space:agent:${agentUid}`;
}

export interface PendingSignIn {
  authorizeUrl: string;
  state: string;
  verifier: string;
  dashboard: string;
}

export async function beginSignIn(opts: {
  dashboard?: string;
  deviceId: string;
  deviceLabel: string;
}): Promise<PendingSignIn> {
  const dashboard = (opts.dashboard ?? CLOUD_DASHBOARD).replace(/\/+$/, "");
  const verifier = randomToken(32);
  const state = randomToken(24);
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    code_challenge: await pkceChallenge(verifier),
    code_challenge_method: "S256",
    state,
    scope: SCOPES.join(" "),
    device_id: opts.deviceId,
    device_label: opts.deviceLabel,
  });
  return { authorizeUrl: `${dashboard}/dashboard/connect/device?${params}`, state, verifier, dashboard };
}

interface Authorized {
  code: string;
  redirectUri?: string;
  tokenEndpoint?: string;
  orgId?: string;
  apiBaseUrl?: string;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * A URL the sign-in or a token answer names: https on mindgraph.cloud or one
 * of its subdomains, or http on loopback for a local dashboard. Anything else
 * is refused, so an answer cannot send the tokens to another host.
 */
function httpsOrLoopback(raw: string, label: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new SignInError(`Invalid ${label} URL.`, "exchange");
  }
  const host = url.hostname.toLowerCase();
  const loopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  const cloud = url.protocol === "https:" && (host === "mindgraph.cloud" || host.endsWith(".mindgraph.cloud"));
  if (!cloud && !loopback) throw new SignInError(`Invalid ${label} URL.`, "exchange");
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new SignInError(`Invalid ${label} URL.`, "exchange");
  return raw.replace(/\/+$/, "");
}

export async function pollForCode(
  pending: PendingSignIn,
  fetchFn: FetchLike,
  opts: { intervalMs?: number; timeoutMs?: number; cancelled?: () => boolean; sleep?: (ms: number) => Promise<void> } = {},
): Promise<Authorized> {
  const interval = opts.intervalMs ?? 2000;
  const deadline = Date.now() + (opts.timeoutMs ?? 10 * 60 * 1000);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => window.setTimeout(r, ms)));
  const url = `${pending.dashboard}/api/connect/device?state=${encodeURIComponent(pending.state)}`;
  while (Date.now() < deadline) {
    if (opts.cancelled?.()) throw new SignInError("Sign-in cancelled.", "cancelled");
    let data: Record<string, unknown> | null = null;
    try {
      const res = await fetchFn(url, { method: "GET" });
      const raw = (await res.json()) as unknown;
      if (raw && typeof raw === "object" && !Array.isArray(raw)) data = raw as Record<string, unknown>;
    } catch {
      // Network or parse error: keep polling until the deadline.
    }
    if (data) {
      if (data.state !== undefined && data.state !== pending.state) {
        throw new SignInError("Sign-in state mismatch.", "mismatch");
      }
      if (data.status === "authorized") {
        const code = str(data.code);
        if (!code) throw new SignInError("Sign-in returned no code.", "exchange");
        return {
          code,
          redirectUri: str(data.redirect_uri),
          tokenEndpoint: str(data.token_endpoint),
          orgId: str(data.org_id),
          apiBaseUrl: str(data.api_base_url),
        };
      }
      if (data.status === "expired" || data.error === "expired_token") throw new SignInError("Sign-in expired.", "expired");
      if (data.status === "denied" || data.error === "access_denied") throw new SignInError("Sign-in was denied.", "denied");
      if (data.status === "claimed") throw new SignInError("Sign-in was already used.", "claimed");
    }
    await sleep(Math.min(interval, Math.max(0, deadline - Date.now())));
  }
  throw new SignInError("Sign-in timed out.", "timeout");
}

function tokenSetFrom(body: Record<string, unknown>, fallback: SessionInfo, previousRefresh: string | null): TokenSet {
  const accessToken = str(body.access_token);
  if (!accessToken) throw new SignInError("No access token returned.", "exchange");
  const expiresIn = typeof body.expires_in === "number" && body.expires_in > 0 ? body.expires_in : 3600;
  const agentUid = agentUidFor(accessToken) ?? fallback.agentUid;
  if (!agentUid) throw new SignInError("The token names no account.", "exchange");
  return {
    accessToken,
    refreshToken: str(body.refresh_token) ?? previousRefresh,
    baseUrl: httpsOrLoopback(str(body.api_base_url) ?? fallback.baseUrl, "API"),
    tokenEndpoint: httpsOrLoopback(str(body.token_endpoint) ?? fallback.tokenEndpoint, "token"),
    orgId: str(body.org_id) ?? fallback.orgId,
    agentUid,
    expiresAt: Date.now() + expiresIn * 1000,
  };
}

export async function exchangeCode(pending: PendingSignIn, authorized: Authorized, fetchFn: FetchLike): Promise<TokenSet> {
  const baseUrl = httpsOrLoopback(authorized.apiBaseUrl ?? CLOUD_API, "API");
  const tokenEndpoint = httpsOrLoopback(authorized.tokenEndpoint ?? `${baseUrl}/oauth/token`, "token");
  const res = await fetchFn(tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: CLIENT_ID,
      code: authorized.code,
      code_verifier: pending.verifier,
      redirect_uri: authorized.redirectUri ?? `${pending.dashboard}/oauth/device/callback`,
    }).toString(),
  });
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    // handled below
  }
  if (!res.ok) throw new SignInError(`Sign-in failed (HTTP ${res.status}).`, "exchange");
  return tokenSetFrom(body, { baseUrl, tokenEndpoint, orgId: authorized.orgId ?? null, agentUid: "", expiresAt: 0 }, null);
}

/**
 * One refresh. 400 with an OAuth error (invalid_grant and kin) means the
 * grant is gone: SignedOutError. 5xx, 429 or no answer: UnreachableError,
 * tokens kept. Cloud rotates the refresh token and answers the same pair to a
 * repeat inside its grace window, so a lost answer is retried once at once.
 */
export async function refreshTokens(current: TokenSet, fetchFn: FetchLike): Promise<TokenSet> {
  if (!current.refreshToken) throw new SignedOutError("no_refresh_token");
  const send = () =>
    fetchFn(current.tokenEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: CLIENT_ID,
        refresh_token: current.refreshToken!,
      }).toString(),
    });
  let res: Response;
  try {
    res = await send();
  } catch {
    try {
      res = await send();
    } catch {
      throw new UnreachableError("MindGraph could not be reached.");
    }
  }
  if (res.status === 429 || res.status >= 500 || res.status === 0) {
    throw new UnreachableError(`MindGraph is unavailable (HTTP ${res.status}).`);
  }
  let body: Record<string, unknown> = {};
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    if (res.ok) throw new UnreachableError("MindGraph returned an invalid answer.");
  }
  if (!res.ok) {
    const code = str(body.error);
    if (code && /^(invalid_grant|invalid_client|unauthorized_client)$/.test(code)) throw new SignedOutError(code);
    // No OAuth answer (a proxy page): nothing says the grant is gone.
    throw new UnreachableError(`Refresh failed (HTTP ${res.status}).`);
  }
  return tokenSetFrom(body, current, current.refreshToken);
}

/** Where a session's halves live: secrets in SecretStorage, the rest in device storage. */
export interface SessionStore {
  load(): TokenSet | null;
  save(tokens: TokenSet): void;
  clear(): void;
}

/**
 * The signed-in session: hands out a fresh access token, refreshing at most
 * once at a time (spec D3). `onSignedOut` fires once when a refresh is
 * refused; the stored tokens are cleared then.
 */
export class CloudSession {
  private inflight: Promise<TokenSet> | null = null;

  constructor(
    private store: SessionStore,
    private fetchFn: FetchLike,
    private onSignedOut: (reason: string) => void,
    private now: () => number = () => Date.now(),
  ) {}

  info(): TokenSet | null {
    return this.store.load();
  }

  /** A token valid for at least another minute, refreshing when needed. */
  async accessToken(force = false): Promise<string> {
    const current = this.store.load();
    if (!current) throw new SignedOutError("not_signed_in");
    if (!force && current.expiresAt - this.now() > 60_000) return current.accessToken;
    return (await this.refresh(current)).accessToken;
  }

  private refresh(current: TokenSet): Promise<TokenSet> {
    if (!this.inflight) {
      this.inflight = refreshTokens(current, this.fetchFn)
        .then((next) => {
          this.store.save(next);
          return next;
        })
        .catch((error: unknown) => {
          if (error instanceof SignedOutError) {
            this.store.clear();
            this.onSignedOut(error.reason);
          }
          throw error;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }
}
