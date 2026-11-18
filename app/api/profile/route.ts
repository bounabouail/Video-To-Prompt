// POST /api/profile  { username }  → an Instagram account's public stats (followers, latest post date,
// total posts when available) via instaloader on this computer. Local use only, like /api/reel.

import { fetchInstagramProfile } from "../../lib/server/instagram-profile";

export const runtime = "nodejs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export async function POST(request: Request) {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) {
    return Response.json({ error: "Account lookups only work when you open the app on localhost." }, { status: 403 });
  }
  let username: unknown;
  try {
    ({ username } = await request.json());
  } catch {
    return Response.json({ error: "Expected JSON: { username }" }, { status: 400 });
  }
  if (typeof username !== "string" || !/^@?[A-Za-z0-9._]{1,30}$/.test(username)) {
    return Response.json({ error: "Not an Instagram username." }, { status: 400 });
  }
  try {
    return Response.json(await fetchInstagramProfile(username));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
