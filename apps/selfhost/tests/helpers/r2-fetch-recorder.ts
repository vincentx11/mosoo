/**
 * Shared recording-fetch helper for R2/S3 mock tests.
 *
 * Byte-fidelity extraction of the `makeRecordingFetch` helper that previously
 * lived inside `r2-s3-mock.test.ts:7-21`. Zero behavioral change — every
 * existing assertion in that suite still exercises the same function.
 *
 * The helper matches outgoing requests by `${method} ${pathname}` against a
 * caller-supplied `Map<string, Response | (() => Response)>`; a function
 * value is invoked per-request (so a fresh `Response` is returned each time,
 * avoiding double-consume), a `Response` value is `.clone()`d, and a miss
 * resolves a 404.
 */

export function makeRecordingFetch(responses: Map<string, Response | (() => Response)>): {
  fn: typeof fetch;
  calls: Request[];
} {
  const calls: Request[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = input instanceof Request ? input.clone() : new Request(input, init);
    calls.push(req);
    const key = `${req.method} ${new URL(req.url).pathname}`;
    const hit = responses.get(key);
    if (typeof hit === "function") return hit();
    if (hit) return hit.clone();
    return new Response("not found", { status: 404 });
  }) as typeof fetch;
  return { fn, calls };
}
