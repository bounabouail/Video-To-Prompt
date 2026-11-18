// POST /api/video-only  (body: the video bytes)  → the same video without its audio track.
// Gemma models accept the picture but refuse audio, so the app sends them this muted copy.
// Uses ffmpeg on this computer (stream copy, no re-encoding), so it only works while the app runs locally.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const runtime = "nodejs";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const MAX_BYTES = 2 * 1024 * 1024 * 1024;

function ffmpeg(args: string[]): Promise<{ code: number | null; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("ffmpeg", args, { windowsHide: true });
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill(), 5 * 60 * 1000);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stderr });
    });
  });
}

export async function POST(request: Request) {
  const host = (request.headers.get("host") ?? "").replace(/:\d+$/, "").toLowerCase();
  if (!LOCAL_HOSTS.has(host)) return Response.json({ error: "Only available on localhost." }, { status: 403 });

  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length || bytes.length > MAX_BYTES) return Response.json({ error: "Send a video up to 2 GB." }, { status: 400 });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "video-to-prompt-mute-"));
  const input = path.join(dir, "in");
  const output = path.join(dir, "out.mp4");
  try {
    fs.writeFileSync(input, bytes);
    let r: { code: number | null; stderr: string };
    try {
      r = await ffmpeg(["-v", "error", "-y", "-i", input, "-an", "-c:v", "copy", "-movflags", "+faststart", output]);
    } catch {
      return Response.json({ error: "ffmpeg is not installed, so models that refuse audio (Gemma) can't be used." }, { status: 501 });
    }
    if (r.code !== 0 || !fs.existsSync(output)) {
      return Response.json({ error: `ffmpeg couldn't remove the audio: ${r.stderr.trim().slice(-200)}` }, { status: 500 });
    }
    return new Response(new Uint8Array(fs.readFileSync(output)), {
      headers: { "Content-Type": "video/mp4", "Cache-Control": "no-store" },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
