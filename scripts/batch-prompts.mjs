// Batch version of the app: run every video in a folder through Gemini with the
// same prompt template and settings, and export the prompts as .txt files.
//
// Usage:
//   node --env-file-if-exists=.env.local scripts/batch-prompts.mjs <videoFolder> [outFolder] [--model <id>]
//
// Needs GEMINI_API_KEY (put it in .env.local). Re-running skips videos that
// already have a .txt, so an interrupted run can simply be started again.

import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI, MediaResolution } from "@google/genai";
import { VIDEO_TO_PROMPT_INSTRUCTION } from "../app/lib/prompt-template.ts";
import { dailyQuotaInfo, dailyQuotaMessage } from "../app/lib/quota.ts";

class DailyQuotaError extends Error {}

const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".avi", ".wmv", ".3gp", ".mkv"]);
const MIME = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv", ".3gp": "video/3gpp", ".mkv": "video/x-matroska" };
const INLINE_MAX_BYTES = 18 * 1024 * 1024;
const SAMPLING_FPS = 2;
const RETRYABLE = new Set([429, 500, 503, 504]);
const MAX_ATTEMPTS = 6;
const BASE_DELAY_MS = 5000; // 5, 10, 20, 40, 80s
const PAUSE_BETWEEN_MS = 4000; // stay under free-tier per-minute limits

const args = process.argv.slice(2);
const modelIdx = args.indexOf("--model");
const model = modelIdx >= 0 ? args.splice(modelIdx, 2)[1] : "gemini-3.8-flash";
const [inDir, outArg] = args;
if (!inDir) {
  console.error("Usage: node scripts/batch-prompts.mjs <videoFolder> [outFolder] [--model <id>]");
  process.exit(1);
}
const outDir = outArg ?? path.join(inDir, "prompts");
const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("Missing GEMINI_API_KEY. Add it to .env.local:  GEMINI_API_KEY=your-key");
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function errMessage(err) {
  const raw = err?.message ?? String(err);
  const i = raw.indexOf("{");
  if (i >= 0) {
    try {
      return JSON.parse(raw.slice(i))?.error?.message ?? raw;
    } catch {}
  }
  return raw;
}

async function withRetry(fn, label) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const status = typeof err?.status === "number" ? err.status : undefined;
      const quota = dailyQuotaInfo(status, err?.message ?? String(err));
      if (quota) throw new DailyQuotaError(dailyQuotaMessage(model, quota));
      if (!RETRYABLE.has(status) || attempt >= MAX_ATTEMPTS) {
        throw new Error(`${status ?? "error"}: ${errMessage(err)}`);
      }
      const delay = BASE_DELAY_MS * 2 ** (attempt - 1) + Math.random() * 1000;
      console.log(`   ${label}: Gemini ${status}, retry ${attempt + 1}/${MAX_ATTEMPTS} in ${Math.round(delay / 1000)}s`);
      await sleep(delay);
    }
  }
}

async function promptFor(ai, filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME[ext] ?? "video/mp4";
  const size = fs.statSync(filePath).size;
  let videoPart;
  if (size <= INLINE_MAX_BYTES) {
    videoPart = { inlineData: { mimeType, data: fs.readFileSync(filePath).toString("base64") } };
  } else {
    const up = await withRetry(() => ai.files.upload({ file: filePath, config: { mimeType } }), "upload");
    let f = up;
    while (f.state !== "ACTIVE") {
      if (f.state === "FAILED") throw new Error("Gemini failed to process the uploaded video.");
      await sleep(2500);
      f = await ai.files.get({ name: up.name });
    }
    videoPart = { fileData: { fileUri: f.uri, mimeType: f.mimeType } };
  }
  videoPart.videoMetadata = { fps: SAMPLING_FPS };

  const res = await withRetry(
    () =>
      ai.models.generateContent({
        model,
        config: { mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH },
        contents: [{ role: "user", parts: [videoPart, { text: VIDEO_TO_PROMPT_INSTRUCTION }] }],
      }),
    "generate",
  );
  const text = res.text?.trim();
  if (!text) throw new Error("Gemini returned an empty response.");
  return text;
}

const videos = fs
  .readdirSync(inDir)
  .filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase()))
  .sort();
fs.mkdirSync(outDir, { recursive: true });
const ai = new GoogleGenAI({ apiKey });

console.log(`${videos.length} videos  ·  model ${model}  ·  output ${outDir}\n`);
const failed = [];
let done = 0;
for (const [i, name] of videos.entries()) {
  const base = path.parse(name).name;
  const outFile = path.join(outDir, `${base}.txt`);
  const tag = `[${i + 1}/${videos.length}] ${name}`;
  if (fs.existsSync(outFile)) {
    console.log(`${tag}  — already done, skipping`);
    done++;
    continue;
  }
  try {
    const t0 = Date.now();
    const text = await promptFor(ai, path.join(inDir, name));
    fs.writeFileSync(outFile, text + "\n", "utf8");
    done++;
    console.log(`${tag}  ✓ ${((Date.now() - t0) / 1000).toFixed(0)}s`);
  } catch (err) {
    if (err instanceof DailyQuotaError) {
      // Every remaining video would hit the same wall, so stop here instead of wasting time.
      const left = videos.length - i;
      console.log(`${tag}  ✗ daily limit reached\n\n${err.message}`);
      console.log(`Stopped with ${left} video${left === 1 ? "" : "s"} left. Finish them with another model, e.g.:`);
      console.log(`  corepack pnpm batch "${inDir}"${outArg ? ` "${outArg}"` : ""} --model gemini-3.5-flash-lite`);
      for (const rest of videos.slice(i)) failed.push({ name: rest, error: "not processed (daily limit)" });
      break;
    }
    failed.push({ name, error: err.message });
    console.log(`${tag}  ✗ ${err.message}`);
  }
  if (i < videos.length - 1) await sleep(PAUSE_BETWEEN_MS);
}

// One combined file with every prompt, in folder order.
const sections = videos
  .map((name) => {
    const f = path.join(outDir, `${path.parse(name).name}.txt`);
    if (!fs.existsSync(f)) return null;
    return `==================== ${name} ====================\n\n${fs.readFileSync(f, "utf8").trim()}\n`;
  })
  .filter(Boolean);
const allFile = path.join(outDir, "ALL_PROMPTS.txt");
fs.writeFileSync(allFile, sections.join("\n\n"), "utf8");

console.log(`\nDone: ${done}/${videos.length} prompts. Combined file: ${allFile}`);
if (failed.length) {
  console.log(`Failed (${failed.length}) — run the same command again to retry just these:`);
  for (const f of failed) console.log(`  - ${f.name}: ${f.error}`);
  process.exitCode = 1;
}
