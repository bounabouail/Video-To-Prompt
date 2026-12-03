// POST /api/account-reels  { account, limit? }  → every reel of an Instagram account with its views, likes and
// comment count, streamed as JSON lines while the list loads (12 reels per Instagram request, via gallery-dl):
//   {"reel": {...}} ... then {"done": n} or {"error": "..."}
// Needs instagram-cookies.txt. Runs on this computer, so it only answers the local browser, like /api/reel.

import { accountFromInput, listAccountReels } from "../../lib/server/instagram-reels";

export const runtime = "nodejs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export async function POST(request: Request) {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return Response.json({ error: "Only available on localhost." }, { status: 403 });
  let body: { account?: unknown; limit?: unknown };
  try {
    body = await request.json();
  } catch {
    return Response.json({ error: "Expected JSON: { account, limit? }" }, { status: 400 });
  }
  const account = typeof body.account === "string" ? accountFromInput(body.account) : null;
  if (!account) return Response.json({ error: "Not an Instagram account name or profile link." }, { status: 400 });
  const limit = typeof body.limit === "number" && body.limit > 0 ? Math.floor(body.limit) : undefined;

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (obj: unknown) => {
        try {
          controller.enqueue(enc.encode(JSON.stringify(obj) + "\n"));
        } catch {
          // the browser went away
        }
      };
      listAccountReels(account, (reel) => send({ reel }), { limit, signal: request.signal })
        .then((n) => send({ done: n }))
        .catch((e) => send({ error: e instanceof Error ? e.message : String(e) }))
        .finally(() => {
          try {
            controller.close();
          } catch {
            // already closed
          }
        });
    },
  });
  return new Response(stream, { headers: { "content-type": "application/x-ndjson; charset=utf-8", "cache-control": "no-store" } });
}
