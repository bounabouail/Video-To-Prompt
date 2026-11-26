// Server-side only: on-screen text of a video via scripts/ocr_video.py (RapidOCR + ffmpeg, offline).
// Used by app/api/ocr/route.ts and scripts/batch-prompts.mjs. Node built-ins and type-only imports only.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { envInt, sharedPool, type PyWorkerPool } from "./py-worker.ts";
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

/**
 * OCR workers kept running between videos (V2P_OCR_WORKERS, default 2: a 4-core laptop reads two videos at once
 * well; each gets an equal share of the CPU threads, V2P_OCR_THREADS to override).
 */
async function ocrPool(projectRoot?: string): Promise<PyWorkerPool> {
  const script = path.join(projectRoot ?? process.env.V2P_ROOT ?? process.cwd(), "scripts", "ocr_video.py");
  if (!fs.existsSync(script)) throw new Error(`Missing ${script}`);
  const py = await findPython();
  const size = envInt("V2P_OCR_WORKERS", 2, 1, 8);
  const threads = envInt("V2P_OCR_THREADS", Math.max(1, Math.floor(os.cpus().length / size)), 1, 64);
  return sharedPool({
    name: "On-screen text reading",
    size,
    timeoutMs: TIMEOUT_MS,
    idleMs: 5 * 60 * 1000,
    command: () => ({ cmd: py[0], args: [...py.slice(1), script, "--serve"], env: { V2P_OCR_THREADS: String(threads) } }),
  });
}

/** Reads the text shown on screen (timed, with placement and size) and the camera cuts. */
export async function readOnScreenText(videoPath: string, projectRoot?: string, signal?: AbortSignal): Promise<VideoText> {
  const pool = await ocrPool(projectRoot);
  const out = await pool.run<Partial<VideoText>>({ video: path.resolve(videoPath) }, signal);
  return { segments: out.segments ?? [], shots: out.shots ?? null, fontSheet: out.fontSheet ?? null, duration: out.duration };
}
