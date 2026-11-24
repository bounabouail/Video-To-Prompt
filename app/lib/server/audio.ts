// Server-side only: what can be heard in a video (voice transcript, music + tempo + style, sound effects)
// via scripts/audio_analyze.py, which runs in its own Python environment (PyTorch's file paths are too long for
// the Microsoft Store Python). Used by app/api/audio/route.ts and scripts/batch-prompts.mjs.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AudioAnalysis } from "../reel-format";

const TIMEOUT_MS = 6 * 60 * 1000;

/** The audio environment's Python: V2P_AUDIO_PYTHON, or %USERPROFILE%\.v2p\venv (made by scripts/setup-audio.cmd). */
function audioPython(): string {
  const configured = process.env.V2P_AUDIO_PYTHON;
  if (configured) return configured;
  const win = path.join(os.homedir(), ".v2p", "venv", "Scripts", "python.exe");
  const unix = path.join(os.homedir(), ".v2p", "venv", "bin", "python");
  return fs.existsSync(win) ? win : unix;
}

export async function analyzeAudio(videoPath: string, projectRoot?: string, signal?: AbortSignal): Promise<AudioAnalysis> {
  const py = audioPython();
  if (!fs.existsSync(py)) {
    throw new Error("Audio tools aren't set up yet. Run scripts\\setup-audio.cmd once (about 1 GB of downloads).");
  }
  const script = path.join(projectRoot ?? process.cwd(), "scripts", "audio_analyze.py");
  const r = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(py, [script, videoPath], { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-4000)));
    const kill = () => child.kill();
    const timer = setTimeout(kill, TIMEOUT_MS);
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
  const line = r.stdout.trim().split(/\r?\n/).pop() ?? "";
  let out: AudioAnalysis & { error?: string };
  try {
    out = JSON.parse(line);
  } catch {
    throw new Error(r.code === null ? "Audio analysis timed out." : `Audio analysis failed: ${r.stderr.trim().split(/\r?\n/).pop() ?? "unknown error"}`);
  }
  if (out.error) throw new Error(out.error);
  return out;
}
