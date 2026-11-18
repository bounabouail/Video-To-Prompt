// POST /api/reel  { url }  → the reel's mp4, with its public details in the X-Reel-Info header.
// Downloads with yt-dlp on this computer, so it only works while the app runs locally (pnpm dev / pnpm start).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ReelInfo } from "../../lib/reel-format";
import { downloadReel, isAllowedReelUrl } from "../../lib/server/ytdlp";

export const runtime = "nodejs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isLocalRequest(request: Request): boolean {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  return LOCAL_HOSTS.has(host);
}

function json(status: number, error: string) {
  return Response.json({ error }, { status });
}

export async function POST(request: Request) {
  // This route runs yt-dlp on the machine serving the app, so only answer the local browser.
  if (!isLocalRequest(request)) return json(403, "Link downloads only work when you open the app on localhost.");

  let url: unknown;
  try {
    ({ url } = await request.json());
  } catch {
    return json(400, "Expected JSON: { url }");
  }
  if (typeof url !== "string" || !isAllowedReelUrl(url)) {
    return json(400, "Paste a TikTok or Instagram link.");
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-to-prompt-reel-"));
  try {
    const { info, filePath } = await downloadReel(url, dir, request.signal);
    const bytes = fs.readFileSync(filePath);
    const headerInfo: ReelInfo = { ...info, description: info.description?.slice(0, 4000) };
    return new Response(new Uint8Array(bytes), {
      headers: {
        "Content-Type": "video/mp4",
        "X-Reel-Info": Buffer.from(JSON.stringify(headerInfo), "utf8").toString("base64"),
        "Cache-Control": "no-store",
      },
    });
  } catch (e) {
    if (request.signal.aborted) return json(499, "Stopped");
    return json(502, e instanceof Error ? e.message : String(e));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
