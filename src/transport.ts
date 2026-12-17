/**
 * A `fetch`-shaped adapter over Obsidian's `requestUrl` (spec D2), passed to
 * the MindGraph SDK so every request avoids CORS. `requestUrl` cannot be
 * aborted, so an aborted signal rejects the caller's promise and the late
 * answer is dropped.
 */

export interface RequestUrlParamLike {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
  throw?: boolean;
}

export interface RequestUrlResponseLike {
  status: number;
  headers: Record<string, string>;
  arrayBuffer: ArrayBuffer;
}

export type RequestUrlLike = (params: RequestUrlParamLike) => Promise<RequestUrlResponseLike>;

const NULL_BODY = new Set([101, 204, 205, 304]);

function headerRecord(init: HeadersInit | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!init) return out;
  new Headers(init).forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error ? reason : new DOMException("The operation was aborted.", "AbortError");
}

export function requestUrlFetch(requestUrl: RequestUrlLike) {
  return async (input: string, init: RequestInit = {}): Promise<Response> => {
    const signal = init.signal ?? undefined;
    if (signal?.aborted) throw abortError(signal);
    const headers = headerRecord(init.headers);
    if (init.body != null && typeof init.body !== "string") {
      // The SDK sends JSON text; anything else would be mangled, so refuse it.
      throw new TypeError("requestUrl adapter sends string bodies only");
    }
    const body = init.body ?? undefined;
    const call = requestUrl({
      url: input,
      method: init.method ?? "GET",
      headers,
      body,
      contentType: headers["content-type"],
      throw: false,
    }).then(
      (res) =>
        new Response(NULL_BODY.has(res.status) ? null : res.arrayBuffer, {
          status: res.status,
          headers: res.headers,
        }),
    );
    if (!signal) return call;
    return await new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(abortError(signal));
      signal.addEventListener("abort", onAbort, { once: true });
      call.then(
        (res) => {
          signal.removeEventListener("abort", onAbort);
          resolve(res);
        },
        (err: unknown) => {
          signal.removeEventListener("abort", onAbort);
          reject(err instanceof Error ? err : new Error(String(err)));
        },
      );
    });
  };
}
