// POST /api/ocr  (body: the video bytes)  → { segments, shots, fontSheet } — the text shown on screen with its
// placement and size (RapidOCR) and the camera cuts (PySceneDetect), read on this computer (free, offline).
// Local use only, like /api/reel.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readOnScreenText } from "../../lib/server/ocr";

export const runtime = "nodejs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

export async function POST(request: Request) {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return Response.json({ error: "Only available on localhost." }, { status: 403 });

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_BYTES) return Response.json({ error: "Send a video up to 2 GB." }, { status: 400 });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-to-prompt-ocr-"));
  const file = path.join(dir, "video.mp4");
  try {
    fs.writeFileSync(file, bytes);
    return Response.json(await readOnScreenText(file, undefined, request.signal));
  } catch (e) {
    return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
