// Server-side only: on-screen text of a video via scripts/ocr_video.py (RapidOCR + ffmpeg, offline).
// Used by app/api/ocr/route.ts and scripts/batch-prompts.mjs. Node built-ins and type-only imports only.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { OnScreenSegment, Shot } from "../reel-format";

const TIMEOUT_MS = 5 * 60 * 1000;
let pythonCmd: string[] | null = null;

function run(cmd: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const kill = () => child.kill();
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      resolve({ code, stdout, stderr });
    });
  });
}

async function findPython(): Promise<string[]> {
  if (pythonCmd) return pythonCmd;
  for (const c of [["python"], ["py"], ["python3"]]) {
    try {
      const r = await run(c[0], ["-c", "import rapidocr; print('ok')"], 60_000);
      if (r.code === 0 && r.stdout.includes("ok")) return (pythonCmd = c);
    } catch {
      // not available this way
    }
  }
  throw new Error("RapidOCR is not installed. Install it with:  python -m pip install -U rapidocr onnxruntime");
}

export interface VideoText {
  /** Timed captions, each with its blocks' placement and size. */
  segments: OnScreenSegment[];
  /** Camera shots between cuts (PySceneDetect); null when scenedetect isn't installed. */
  shots: Shot[] | null;
  /** JPEG (base64) of the caption crops, numbered, for the AI font description; null when there's no text. */
  fontSheet: string | null;
  duration?: number;
}

/** Reads the text shown on screen (timed, with placement and size) and the camera cuts. */
export async function readOnScreenText(videoPath: string, projectRoot?: string, signal?: AbortSignal): Promise<VideoText> {
  const script = path.join(projectRoot ?? process.cwd(), "scripts", "ocr_video.py");
  if (!fs.existsSync(script)) throw new Error(`Missing ${script}`);
  const py = await findPython();
  const r = await run(py[0], [...py.slice(1), script, videoPath], TIMEOUT_MS, signal);
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  let out: Partial<VideoText> & { error?: string };
  try {
    out = JSON.parse(line);
  } catch {
    throw new Error(r.code === null ? "On-screen text reading timed out." : `OCR failed: ${(r.stderr || line).trim().slice(-200)}`);
  }
  if (out.error) throw new Error(out.error);
  return { segments: out.segments ?? [], shots: out.shots ?? null, fontSheet: out.fontSheet ?? null, duration: out.duration };
}
