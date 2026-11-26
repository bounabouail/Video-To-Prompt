// Server-side only: what can be heard in a video (voice transcript, music + tempo + style, sound effects)
// via scripts/audio_analyze.py, which runs in its own Python environment (PyTorch's file paths are too long for
// the Microsoft Store Python). Used by app/api/audio/route.ts and scripts/batch-prompts.mjs.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AudioAnalysis } from "../reel-format";
import { envInt, sharedPool } from "./py-worker.ts";

const TIMEOUT_MS = 6 * 60 * 1000;

/** The audio environment's Python: V2P_AUDIO_PYTHON, or %USERPROFILE%\.v2p\venv (made by scripts/setup-audio.cmd). */
function audioPython(): string {
  const configured = process.env.V2P_AUDIO_PYTHON;
  if (configured) return configured;
  const win = path.join(os.homedir(), ".v2p", "venv", "Scripts", "python.exe");
  const unix = path.join(os.homedir(), ".v2p", "venv", "bin", "python");
  return fs.existsSync(win) ? win : unix;
}

/**
 * Audio workers kept running between videos, models loaded (V2P_AUDIO_WORKERS, default 1: the models take about
 * 1 GB of memory per worker, and one worker already keeps up with Gemini).
 */
export async function analyzeAudio(videoPath: string, projectRoot?: string, signal?: AbortSignal): Promise<AudioAnalysis> {
  const py = audioPython();
  if (!fs.existsSync(py)) {
    throw new Error("Audio tools aren't set up yet. Run scripts\\setup-audio.cmd once (about 1 GB of downloads).");
  }
  const script = path.join(projectRoot ?? process.env.V2P_ROOT ?? process.cwd(), "scripts", "audio_analyze.py");
  const pool = sharedPool({
    name: "Audio analysis",
    size: envInt("V2P_AUDIO_WORKERS", 1, 1, 4),
    timeoutMs: TIMEOUT_MS,
    idleMs: 5 * 60 * 1000,
    command: () => ({ cmd: py, args: [script, "--serve"] }),
  });
  return pool.run<AudioAnalysis>({ video: path.resolve(videoPath) }, signal);
}
