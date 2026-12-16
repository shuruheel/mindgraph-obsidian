/**
 * Where notes go (spec D3), as the ports the sync engine and the panel use.
 * Every request goes through the `requestUrl` adapter (D2). Logs never carry
 * note text, queries, bodies or tokens.
 */

import { MindGraph, MindGraphError, type RetrieveContextResponse } from "mindgraph";
import { CloudSession, SignedOutError, UnreachableError, personalSpaceUid, type FetchLike } from "./cloud-auth";
import type { MemoryPort, RememberInput } from "./sync";

export interface Destination {
  /** Server URL and organization; pending removals are keyed by it (D7). */
  key: string;
  /** The personal Space notes go to (D16). */
  spaceUid: string;
  memory: MemoryPort;
  related(query: string, opts: { nodeLimit: number; chunkLimit: number }): Promise<RetrieveContextResponse>;
}

/**
 * An error the sync engine classifies by `status` (sync.ts `classify`). A
 * rejection that is not an HTTP answer (no network, DNS, TLS, timeout) is
 * offline, not a fault of one note.
 */
export function withStatus(error: unknown): unknown {
  if (error instanceof SignedOutError) return { status: 401, code: "signed_out" };
  if (error instanceof UnreachableError) return { status: 0, code: "unreachable" };
  if (error instanceof MindGraphError) return { status: error.status, code: error.code ?? `http_${error.status}` };
  if (error instanceof Error) return { status: 0, code: "unreachable" };
  return error;
}

function adapters(call: <T>(op: (client: MindGraph) => Promise<T>) => Promise<T>, spaceUid: string) {
  const memory: MemoryPort = {
    async remember(input: RememberInput) {
      const res = await call((c) =>
        c.remember(input.text, {
          custom_id: input.custom_id,
          label: input.label,
          space_uid: input.space_uid || undefined,
        }),
      );
      return res.uid;
    },
    async forget(customId: string) {
      try {
        await call((c) => c.forget({ custom_id: customId }, { reason: "Removed from Obsidian" }));
      } catch (error) {
        // Already gone on this destination counts as done; flushPending only
        // ever calls forget against the item's own destination (D7).
        const e = error as { status?: number };
        if (e?.status === 404) return;
        throw error;
      }
    },
  };
  return {
    memory,
    related: (query: string, opts: { nodeLimit: number; chunkLimit: number }) =>
      call((c) =>
        c.retrieveContext({ query, node_limit: opts.nodeLimit, chunk_limit: opts.chunkLimit, article_limit: 0 }),
      ),
    spaceUid,
  };
}

export function cloudDestination(session: CloudSession, fetchFn: FetchLike): Destination | null {
  const info = session.info();
  if (!info) return null;
  const client = (token: string) =>
    new MindGraph({ baseUrl: info.baseUrl, jwt: token, fetch: fetchFn, maxRetries: 0, timeoutMs: 60_000 });
  const call = async <T>(op: (c: MindGraph) => Promise<T>): Promise<T> => {
    try {
      try {
        return await op(client(await session.accessToken()));
      } catch (error) {
        // An API 401: one refresh, one retry (D14).
        if (error instanceof MindGraphError && error.status === 401) {
          return await op(client(await session.accessToken(true)));
        }
        throw error;
      }
    } catch (error) {
      throw withStatus(error);
    }
  };
  const spaceUid = personalSpaceUid(info.agentUid);
  return { key: `${info.baseUrl}|${info.orgId ?? ""}`, ...adapters(call, spaceUid) };
}

/**
 * Another server (D3): https (or loopback) plus an API key. The key's agent
 * identity is not visible to the plugin, so items go to the server's default
 * Space and the server's own scoping applies.
 */
export function serverDestination(baseUrl: string, apiKey: string, fetchFn: FetchLike): Destination {
  const spaceUid = "";
  const client = new MindGraph({ baseUrl, apiKey, fetch: fetchFn, maxRetries: 0, timeoutMs: 60_000 });
  const call = async <T>(op: (c: MindGraph) => Promise<T>): Promise<T> => {
    try {
      return await op(client);
    } catch (error) {
      throw withStatus(error);
    }
  };
  return { key: `${baseUrl.replace(/\/+$/, "")}|`, ...adapters(call, spaceUid) };
}

export function validServerUrl(raw: string): string | null {
  try {
    const url = new URL(raw.trim());
    const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "[::1]";
    if (url.protocol === "https:" || (url.protocol === "http:" && loopback)) return url.toString().replace(/\/+$/, "");
  } catch {
    // fall through
  }
  return null;
}
