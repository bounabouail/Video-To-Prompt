// POST /api/reel-info  { url }  → the reel's current public details (views when logged in, likes, comments,
// description…) without downloading the video. Used by the History tab to refresh old prompts.
// Runs yt-dlp on this computer, so it only answers the local browser, like /api/reel.

import { fetchReelInfo, isAllowedReelUrl } from "../../lib/server/ytdlp";

export const runtime = "nodejs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export async function POST(request: Request) {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return Response.json({ error: "Only available on localhost." }, { status: 403 });
  let url: unknown;
  try {
    ({ url } = await request.json());
  } catch {
    return Response.json({ error: "Expected JSON: { url }" }, { status: 400 });
  }
  if (typeof url !== "string" || !isAllowedReelUrl(url)) return Response.json({ error: "Not a TikTok or Instagram link." }, { status: 400 });
  try {
    return Response.json(await fetchReelInfo(url, request.signal));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  }
}
