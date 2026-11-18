// Batch version of the app. Three ways to use it:
//
//   1) A folder of videos:
//        pnpm batch "<videoFolder>" [outFolder] [--model <id>]
//   2) A .txt file of TikTok / Instagram links (one per line). Each reel is downloaded with
//      yt-dlp (free), and its link, account, views, likes, comments, shares, saves and
//      description are written above the prompt:
//        pnpm batch "<links.txt>" [outFolder] [--model <id>]
//   3) Add reel details to prompts made earlier from Instagram files named
//      <account>_<shortcode>.txt (no Gemini calls, prompts are kept as they are):
//        pnpm batch --enrich "<promptsFolder>"
//
// Output: one .txt per video, ALL_PROMPTS.txt, and reels.csv (links/enrich modes).
// Needs GEMINI_API_KEY in .env.local for modes 1 and 2. Re-running skips finished videos.

import fs from "node:fs";
import path from "node:path";
import { GoogleGenAI, MediaResolution } from "@google/genai";
import { VIDEO_TO_PROMPT_INSTRUCTION } from "../app/lib/prompt-template.ts";
import { dailyQuotaInfo, dailyQuotaMessage } from "../app/lib/quota.ts";
import { extractLinks, formatPromptFile, formatReelsCsv, promptFromFile } from "../app/lib/reel-format.ts";
import { downloadReel, fetchReelInfo, probeDuration } from "../app/lib/server/ytdlp.ts";

class DailyQuotaError extends Error {}

const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".avi", ".wmv", ".3gp", ".mkv"]);
const MIME = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv", ".3gp": "video/3gpp", ".mkv": "video/x-matroska" };
const INLINE_MAX_BYTES = 18 * 1024 * 1024;
const SAMPLING_FPS = 2;
const RETRYABLE = new Set([429, 500, 503, 504]);
const MAX_ATTEMPTS = 6;
const BASE_DELAY_MS = 5000; // 5, 10, 20, 40, 80s
const PAUSE_BETWEEN_MS = 4000; // stay under free-tier per-minute limits
const ALL_FILE = "ALL_PROMPTS.txt";
const CSV_FILE = "reels.csv";
const META_FILE = ".reels.json"; // link -> txt file, txt file -> reel details

// ---------- args ----------

const args = process.argv.slice(2);
const take = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const model = take("--model") ?? "gemini-3.8-flash";
const enrich = args.includes("--enrich");
if (enrich) args.splice(args.indexOf("--enrich"), 1);
const [input, outArg] = args;
if (!input) {
  console.error(
    'Usage:\n  pnpm batch "<videoFolder | links.txt>" [outFolder] [--model <id>]\n  pnpm batch --enrich "<promptsFolder>"',
  );
  process.exit(1);
}
const linksMode = !enrich && fs.statSync(input).isFile();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeName = (s) => s.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/\s+/g, "_").slice(0, 120);

// ---------- Gemini ----------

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

let ai = null;
function gemini() {
  if (ai) return ai;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    console.error("Missing GEMINI_API_KEY. Add it to .env.local:  GEMINI_API_KEY=your-key");
    process.exit(1);
  }
  ai = new GoogleGenAI({ apiKey });
  return ai;
}

async function promptFor(filePath) {
  const client = gemini();
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME[ext] ?? "video/mp4";
  const size = fs.statSync(filePath).size;
  let videoPart;
  if (size <= INLINE_MAX_BYTES) {
    videoPart = { inlineData: { mimeType, data: fs.readFileSync(filePath).toString("base64") } };
  } else {
    const up = await withRetry(() => client.files.upload({ file: filePath, config: { mimeType } }), "upload");
    let f = up;
    while (f.state !== "ACTIVE") {
      if (f.state === "FAILED") throw new Error("Gemini failed to process the uploaded video.");
      await sleep(2500);
      f = await client.files.get({ name: up.name });
    }
    videoPart = { fileData: { fileUri: f.uri, mimeType: f.mimeType } };
  }
  videoPart.videoMetadata = { fps: SAMPLING_FPS };

  const res = await withRetry(
    () =>
      client.models.generateContent({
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

// ---------- outputs ----------

function loadMeta(outDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(outDir, META_FILE), "utf8"));
  } catch {
    return { byUrl: {}, info: {} };
  }
}
function saveMeta(outDir, meta) {
  fs.writeFileSync(path.join(outDir, META_FILE), JSON.stringify(meta, null, 2), "utf8");
}

/** Rebuild ALL_PROMPTS.txt (and reels.csv when there are reel details) from the .txt files. */
function writeCombined(outDir, meta, order) {
  const txts = (order ?? fs.readdirSync(outDir).filter((f) => f.endsWith(".txt") && f !== ALL_FILE).sort())
    .filter((f) => fs.existsSync(path.join(outDir, f)));
  const all = txts
    .map((f) => `==================== ${f.replace(/\.txt$/, "")} ====================\n\n${fs.readFileSync(path.join(outDir, f), "utf8").trim()}\n`)
    .join("\n\n");
  fs.writeFileSync(path.join(outDir, ALL_FILE), all, "utf8");
  const rows = txts.filter((f) => meta.info[f]).map((f) => ({ info: meta.info[f], promptFile: f }));
  if (rows.length) fs.writeFileSync(path.join(outDir, CSV_FILE), formatReelsCsv(rows), "utf8");
  return { prompts: txts.length, rows: rows.length };
}

function printDailyStop(err, tag, left, resumeTarget) {
  console.log(`${tag}  ✗ daily limit reached\n\n${err.message}`);
  console.log(`Stopped with ${left} left. Finish them with another model, e.g.:`);
  console.log(`  corepack pnpm batch "${resumeTarget}"${outArg ? ` "${outArg}"` : ""} --model gemini-3.5-flash-lite`);
}

// ---------- mode 1: folder of videos ----------

async function runFolder() {
  const outDir = outArg ?? path.join(input, "prompts");
  fs.mkdirSync(outDir, { recursive: true });
  const videos = fs.readdirSync(input).filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase())).sort();
  const meta = loadMeta(outDir);
  console.log(`${videos.length} videos  ·  model ${model}  ·  output ${outDir}\n`);
  const failed = [];
  let done = 0;
  for (const [i, name] of videos.entries()) {
    const txt = `${path.parse(name).name}.txt`;
    const tag = `[${i + 1}/${videos.length}] ${name}`;
    if (fs.existsSync(path.join(outDir, txt))) {
      console.log(`${tag}  — already done, skipping`);
      done++;
      continue;
    }
    try {
      const t0 = Date.now();
      const prompt = await promptFor(path.join(input, name));
      fs.writeFileSync(path.join(outDir, txt), formatPromptFile(prompt, meta.info[txt]), "utf8");
      done++;
      console.log(`${tag}  ✓ ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (err) {
      if (err instanceof DailyQuotaError) {
        printDailyStop(err, tag, videos.length - i, input);
        for (const rest of videos.slice(i)) failed.push({ name: rest, error: "not processed (daily limit)" });
        break;
      }
      failed.push({ name, error: err.message });
      console.log(`${tag}  ✗ ${err.message}`);
    }
    if (i < videos.length - 1) await sleep(PAUSE_BETWEEN_MS);
  }
  writeCombined(outDir, meta, videos.map((v) => `${path.parse(v).name}.txt`));
  return { done, total: videos.length, failed, outDir };
}

// ---------- mode 2: links file ----------

async function runLinks() {
  const outDir = outArg ?? path.join(path.dirname(input), "prompts");
  const videosDir = path.join(outDir, "videos");
  fs.mkdirSync(videosDir, { recursive: true });
  const { links, skipped } = extractLinks(fs.readFileSync(input, "utf8"));
  if (skipped.length) console.log(`Skipping ${skipped.length} non-TikTok/Instagram link(s): ${skipped.join(", ")}`);
  const meta = loadMeta(outDir);
  console.log(`${links.length} links  ·  model ${model}  ·  output ${outDir}\n`);
  const failed = [];
  const order = [];
  let done = 0;
  for (const [i, url] of links.entries()) {
    const tag = `[${i + 1}/${links.length}] ${url}`;
    const existing = meta.byUrl[url];
    if (existing && fs.existsSync(path.join(outDir, existing))) {
      console.log(`${tag}  — already done, skipping`);
      order.push(existing);
      done++;
      continue;
    }
    try {
      const t0 = Date.now();
      let dl;
      try {
        dl = await downloadReel(url, videosDir);
      } catch (e) {
        // Instagram/TikTok sometimes refuse one request; one slower retry usually works.
        console.log(`   download failed (${e.message}), retrying in 10s`);
        await sleep(10_000);
        dl = await downloadReel(url, videosDir);
      }
      const { info, filePath } = dl;
      const tDl = ((Date.now() - t0) / 1000).toFixed(0);
      const prompt = await promptFor(filePath);
      const txt = `${safeName(`${info.account ?? info.platform}_${info.id ?? i + 1}`)}.txt`;
      fs.writeFileSync(path.join(outDir, txt), formatPromptFile(prompt, info), "utf8");
      meta.byUrl[url] = txt;
      meta.info[txt] = info;
      saveMeta(outDir, meta);
      order.push(txt);
      done++;
      const stats = [info.views !== undefined && `${info.views.toLocaleString("en-US")} views`, info.likes !== undefined && `${info.likes.toLocaleString("en-US")} likes`].filter(Boolean).join(", ");
      console.log(`${tag}  ✓ @${info.account ?? "?"}${stats ? ` (${stats})` : ""} · download ${tDl}s · total ${((Date.now() - t0) / 1000).toFixed(0)}s`);
    } catch (err) {
      if (err instanceof DailyQuotaError) {
        printDailyStop(err, tag, links.length - i, input);
        for (const rest of links.slice(i)) failed.push({ name: rest, error: "not processed (daily limit)" });
        break;
      }
      failed.push({ name: url, error: err.message });
      console.log(`${tag}  ✗ ${err.message}`);
    }
    if (i < links.length - 1) await sleep(PAUSE_BETWEEN_MS);
  }
  writeCombined(outDir, meta, order);
  return { done, total: links.length, failed, outDir };
}

// ---------- mode 3: add details to existing prompts ----------

async function runEnrich() {
  const outDir = input;
  const videoDir = path.dirname(path.resolve(outDir)); // where the original videos usually are
  const meta = loadMeta(outDir);
  const txts = fs.readdirSync(outDir).filter((f) => f.endsWith(".txt") && f !== ALL_FILE).sort();
  console.log(`${txts.length} prompt files  ·  reading reel details with yt-dlp (no Gemini calls)\n`);
  const failed = [];
  let done = 0;
  for (const [i, f] of txts.entries()) {
    const tag = `[${i + 1}/${txts.length}] ${f}`;
    const base = f.replace(/\.txt$/, "");
    const text = fs.readFileSync(path.join(outDir, f), "utf8");
    if (meta.info[f] && text.includes("\nPROMPT:\n")) {
      console.log(`${tag}  — already has details, skipping`);
      done++;
      continue;
    }
    // Instagram downloads are usually named <account>_<11-char shortcode>.
    const m = base.match(/^(.+)_([A-Za-z0-9_-]{11})$/);
    if (!m) {
      failed.push({ name: f, error: "can't tell which reel this is from the file name" });
      console.log(`${tag}  ✗ can't tell which reel this is from the file name`);
      continue;
    }
    const url = `https://www.instagram.com/reel/${m[2]}/`;
    try {
      let info;
      try {
        info = await fetchReelInfo(url);
      } catch (e) {
        console.log(`   lookup failed (${e.message}), retrying in 10s`);
        await sleep(10_000);
        info = await fetchReelInfo(url);
      }
      if (info.duration === undefined) {
        const local = path.join(videoDir, `${base}.mp4`);
        if (fs.existsSync(local)) info.duration = await probeDuration(local);
      }
      fs.writeFileSync(path.join(outDir, f), formatPromptFile(promptFromFile(text), info), "utf8");
      meta.info[f] = info;
      meta.byUrl[url] = f;
      saveMeta(outDir, meta);
      done++;
      console.log(`${tag}  ✓ @${info.account} · ${info.likes?.toLocaleString("en-US") ?? "?"} likes · ${info.comments?.toLocaleString("en-US") ?? "?"} comments`);
    } catch (err) {
      failed.push({ name: f, error: err.message });
      console.log(`${tag}  ✗ ${err.message}`);
    }
    if (i < txts.length - 1) await sleep(2000); // be gentle with Instagram
  }
  writeCombined(outDir, meta);
  return { done, total: txts.length, failed, outDir };
}

// ---------- main ----------

const result = enrich ? await runEnrich() : linksMode ? await runLinks() : await runFolder();
const csv = fs.existsSync(path.join(result.outDir, CSV_FILE)) ? ` and ${path.join(result.outDir, CSV_FILE)}` : "";
console.log(`\nDone: ${result.done}/${result.total}. Combined file: ${path.join(result.outDir, ALL_FILE)}${csv}`);
if (result.failed.length) {
  console.log(`Failed (${result.failed.length}) — run the same command again to retry just these:`);
  for (const f of result.failed) console.log(`  - ${f.name}: ${f.error}`);
  process.exitCode = 1;
}
