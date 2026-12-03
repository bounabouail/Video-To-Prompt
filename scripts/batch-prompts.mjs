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
//   4) Every reel of an Instagram account (needs instagram-cookies.txt). The list, with views, likes and
//      comment counts, comes 12 reels per request (gallery-dl), and processing starts as soon as the first
//      page arrives:
//        pnpm batch --account pickaro.us [outFolder] [--limit 500] [--low-res]
//
// Output: one .txt per video, ALL_PROMPTS.txt, and reels.csv (links/account/enrich modes).
// Needs GEMINI_API_KEY in .env.local for modes 1, 2 and 4. Re-running skips finished videos. When the free
// Gemini quota runs out, links/account runs keep doing the local work for the rest; re-run later to add prompts.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GoogleGenAI, MediaResolution } from "@google/genai";
import { VIDEO_TO_PROMPT_INSTRUCTION } from "../app/lib/prompt-template.ts";
import { ModelKeyPool, isAllLimitsError, modelChain, needsVideoOnly, runWithFallback } from "../app/lib/quota.ts";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { commentAnalysisReport, extractLinks, formatPromptFile, formatReelsCsv, promptFromFile, withAccountStats, withListedNumbers } from "../app/lib/reel-format.ts";
import { downloadReel, fetchReelInfo, instagramCookiesFile, probeDuration } from "../app/lib/server/ytdlp.ts";
import { fetchInstagramProfile } from "../app/lib/server/instagram-profile.ts";
import { readOnScreenText } from "../app/lib/server/ocr.ts";
import { TEXT_STYLE_INSTRUCTION, TEXT_STYLE_MODELS, applyTextStyles, fillMissingStyles, parseTextStyles } from "../app/lib/text-style.ts";
import { analyzeAudio } from "../app/lib/server/audio.ts";
import { closeAllPools } from "../app/lib/server/py-worker.ts";
import { accountFromInput, listAccountReels } from "../app/lib/server/instagram-reels.ts";

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
process.env.V2P_ROOT ??= PROJECT_ROOT; // where ytdlp.ts finds the views plugin and instagram-cookies.txt

/** Adds followers / latest post (instaloader) to an Instagram reel's details. Never throws. */
async function addAccountStats(info) {
  if (info.platform !== "instagram" || !info.account) return { info, ok: true };
  try {
    const p = await fetchInstagramProfile(info.account, PROJECT_ROOT);
    return { info: withAccountStats(info, p), ok: true };
  } catch (e) {
    const definitive = /not found/i.test(e.message);
    return { info: withAccountStats(info, null, e.message), ok: definitive };
  }
}

const VIDEO_EXT = new Set([".mp4", ".mov", ".webm", ".avi", ".wmv", ".3gp", ".mkv"]);
const MIME = { ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".avi": "video/x-msvideo", ".wmv": "video/x-ms-wmv", ".3gp": "video/3gpp", ".mkv": "video/x-matroska" };
const INLINE_MAX_BYTES = 18 * 1024 * 1024;
const SAMPLING_FPS = 2;
// Short pause between videos per worker: per-minute limits are now handled by waiting exactly as long as
// Gemini asks (see app/lib/quota.ts), so a long fixed pause only wasted time.
const PAUSE_BETWEEN_MS = 300;
const ALL_FILE = "ALL_PROMPTS.txt";
const CSV_FILE = "reels.csv";
const ANALYSIS_FILE = "COMMENTS_VS_TEXT.md";
const META_FILE = ".reels.json"; // link -> txt file, txt file -> reel details

// ---------- args ----------

const args = process.argv.slice(2);
const take = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const model = take("--model") ?? "gemini-4-hydrogen";
const flag = (name) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const enrich = flag("--enrich");
const autoSwitch = !flag("--no-switch"); // on by default: continue with the next free model when one runs out
const ocrOn = !flag("--no-ocr"); // on by default: read on-screen text locally (RapidOCR), alongside Gemini
const audioOn = !flag("--no-audio"); // on by default: voice, music, sound effects (PANNs + faster-whisper), alongside Gemini
// Videos processed at once (1-8). Each spends most of its time waiting on downloads / Gemini / Instagram; the
// CPU-heavy steps are capped by the OCR and audio worker pools and Instagram by the site limiter, so 3 is safe.
const PARALLEL = Math.max(1, Math.min(8, Number(take("--parallel") ?? 3) || 3));
const accountArg = take("--account"); // every reel of an Instagram account (name, @name or profile link)
const LIMIT = Math.max(0, Number(take("--limit") ?? 0) || 0); // --account: only the newest N reels
const relist = flag("--relist"); // --account: fetch the reel list again even if it was saved in the last 24 h
// Low video resolution: ~3x fewer Gemini tokens per video (more videos per day / per dollar). The on-screen text
// is read locally at full resolution either way.
const lowRes = flag("--low-res");
// When every free model / key is used up: by default links/account runs keep downloading and reading the remaining
// reels locally (text, cuts, audio, numbers) so the next run only has to write their prompts.
const stopOnQuota = flag("--stop-on-quota");
const account = accountArg ? accountFromInput(accountArg) : null;
if (accountArg && !account) {
  console.error(`Not an Instagram account: ${accountArg}  (use a name like pickaro.us or a link like https://www.instagram.com/pickaro.us/reels/)`);
  process.exit(1);
}
const [input, outArg] = account ? [undefined, args[0]] : args;
if (!input && !account) {
  console.error(
    'Usage:\n  pnpm batch "<videoFolder | links.txt>" [outFolder] [--model <id>]\n  pnpm batch --account <name | profile link> [outFolder] [--limit N] [--low-res]\n  pnpm batch --enrich "<promptsFolder>"',
  );
  process.exit(1);
}
const linksMode = !enrich && !account && fs.statSync(input).isFile();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const safeName = (s) => s.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/\s+/g, "_").slice(0, 120);

// ---------- Gemini (with key + model fallback) ----------

let pool = null;
// GEMINI_API_KEYS=key1,key2 (comma / space / newline separated) and/or GEMINI_API_KEY=key
const apiKeys = () =>
  [process.env.GEMINI_API_KEYS, process.env.GEMINI_API_KEY]
    .filter(Boolean)
    .flatMap((v) => v.split(/[\s,;]+/))
    .filter(Boolean);
function getPool() {
  if (pool) return pool;
  const keys = apiKeys();
  if (!keys.length) {
    console.error("Missing Gemini API key. Add it to .env.local:  GEMINI_API_KEY=your-key  (or GEMINI_API_KEYS=key1,key2)");
    process.exit(1);
  }
  pool = new ModelKeyPool(modelChain(model, autoSwitch), keys);
  console.log(
    `Models: ${pool.models.join(" → ")}${autoSwitch ? "" : " (auto-switch off)"}  ·  ${pool.keys.length} API key${pool.keys.length === 1 ? "" : "s"}`,
  );
  return pool;
}

/** A copy without the audio track, for models that refuse audio (Gemma). Cached next to the system temp dir. */
const mutedCache = new Map();
function videoOnlyCopy(filePath) {
  if (mutedCache.has(filePath)) return mutedCache.get(filePath);
  const out = path.join(os.tmpdir(), `v2p-noaudio-${process.pid}-${mutedCache.size}.mp4`);
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", filePath, "-an", "-c:v", "copy", out], { windowsHide: true, encoding: "utf8" });
  if (r.error || r.status !== 0) {
    // status 404 → "model not available here", so the fallback skips this model.
    throw Object.assign(new Error(`picture-only copy failed (${r.error?.message ?? r.stderr?.trim().slice(-120)}); model is not supported here`), { status: 404 });
  }
  mutedCache.set(filePath, out);
  process.once("exit", () => fs.rmSync(out, { force: true }));
  return out;
}

async function videoPartFor(client, filePath, keyIndex, uploads) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = MIME[ext] ?? "video/mp4";
  if (fs.statSync(filePath).size <= INLINE_MAX_BYTES) {
    return { inlineData: { mimeType, data: fs.readFileSync(filePath).toString("base64") }, videoMetadata: { fps: SAMPLING_FPS } };
  }
  // Uploaded files belong to one key's project, so upload once per key.
  const cacheKey = `${filePath}|${keyIndex}`;
  if (uploads.has(cacheKey)) return uploads.get(cacheKey);
  const up = await client.files.upload({ file: filePath, config: { mimeType } });
  let f = up;
  while (f.state !== "ACTIVE") {
    if (f.state === "FAILED") throw new Error("Gemini failed to process the uploaded video.");
    await sleep(2500);
    f = await client.files.get({ name: up.name });
  }
  const part = { fileData: { fileUri: f.uri, mimeType: f.mimeType }, videoMetadata: { fps: SAMPLING_FPS } };
  uploads.set(cacheKey, part);
  return part;
}

/** Writes the prompt for one video; moves to the next key / free model when one hits a limit. */
async function promptFor(filePath) {
  const p = getPool();
  const uploads = new Map();
  const { value: text, attempt } = await runWithFallback({
    pool: p,
    getStatus: (e) => (typeof e?.status === "number" ? e.status : undefined),
    isAbort: () => false,
    sleep,
    onEvent: (e) =>
      console.log(
        e.type === "retry"
          ? `   ${e.model}: ${e.reason}, retry ${e.attempt}/${e.maxAttempts} in ${Math.round((e.retryAt - Date.now()) / 1000)}s`
          : `   switching ${e.from} → ${e.to} (${e.reason})`,
      ),
    run: async (a) => {
      const client = new GoogleGenAI({ apiKey: a.key });
      const src = needsVideoOnly(a.model) ? videoOnlyCopy(filePath) : filePath;
      const videoPart = await videoPartFor(client, src, a.keyIndex, uploads);
      const res = await client.models.generateContent({
        model: a.model,
        config: { mediaResolution: lowRes ? MediaResolution.MEDIA_RESOLUTION_LOW : MediaResolution.MEDIA_RESOLUTION_HIGH },
        contents: [{ role: "user", parts: [videoPart, { text: VIDEO_TO_PROMPT_INSTRUCTION }] }],
      });
      const out = res.text?.trim();
      if (!out) throw new Error("Gemini returned an empty response.");
      return out;
    },
  });
  return { text, model: attempt.model, videoOnly: needsVideoOnly(attempt.model), label: p.label(attempt) };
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
  const rows = txts.filter((f) => meta.info[f]).map((f) => ({ info: meta.info[f], promptFile: f, onScreen: meta.ocr?.[f], audio: meta.audio?.[f], shots: meta.shots?.[f] }));
  if (rows.length) fs.writeFileSync(path.join(outDir, CSV_FILE), formatReelsCsv(rows), "utf8");
  // How comments relate to the on-screen text (needs comment counts, i.e. links / --enrich).
  if (rows.filter((r) => r.info.comments !== undefined).length >= 3) {
    const report = commentAnalysisReport(rows.map((r) => ({ name: r.promptFile.replace(/\.txt$/, ""), info: r.info, onScreen: r.onScreen, shots: r.shots })));
    fs.writeFileSync(path.join(outDir, ANALYSIS_FILE), report, "utf8");
  }
  return { prompts: txts.length, rows: rows.length };
}

function printDailyStop(err, tag, left, resumeTarget) {
  console.log(`${tag}  ✗ out of quota\n\n${err.message}`);
  console.log(`Stopped with ${left} left. Add another key to GEMINI_API_KEYS in .env.local, or run the same command again later:`);
  console.log(`  corepack pnpm batch "${resumeTarget}"${outArg ? ` "${outArg}"` : ""}`);
}

// ---------- speed: several videos at once, OCR alongside Gemini ----------

/**
 * Runs `work(item, i)` on up to PARALLEL items at a time. Setting `ctl.stop` (e.g. every model is out of
 * quota) stops new items from starting; items never started are returned so they can be reported.
 */
async function forEachParallel(source, work) {
  // An array, or a WorkQueue that is still being filled (the account's reel list arrives page by page).
  const q = Array.isArray(source) ? Object.assign(new WorkQueue(), { items: source, closed: true }) : source;
  const ctl = { stop: false };
  const started = new Set();
  let next = 0;
  const worker = async (w) => {
    if (w > 0) await sleep(w * 1500); // stagger the first requests a little
    while (!ctl.stop) {
      if (next >= q.items.length) {
        if (q.closed) break;
        await q.wait();
        continue;
      }
      const i = next++;
      started.add(i);
      await work(q.items[i], i, ctl);
      if (!ctl.stop && (next < q.items.length || !q.closed)) await sleep(PAUSE_BETWEEN_MS);
    }
  };
  const workers = Array.isArray(source) ? Math.min(PARALLEL, source.length) : PARALLEL;
  await Promise.all(Array.from({ length: Math.max(1, workers) }, (_, w) => worker(w)));
  return q.items.filter((_, i) => !started.has(i));
}

/** Items to process that can keep arriving while the first ones are already being worked on. */
class WorkQueue {
  items = [];
  closed = false;
  #waiters = [];
  push(x) {
    this.items.push(x);
    this.#wake();
  }
  close() {
    this.closed = true;
    this.#wake();
  }
  wait() {
    return new Promise((r) => this.#waiters.push(r));
  }
  #wake() {
    for (const r of this.#waiters.splice(0)) r();
  }
}

/** Voice, music and sound effects with local open-source tools; never throws (a failure just leaves it out). */
async function audioFor(filePath, tag) {
  if (!audioOn) return undefined;
  try {
    return await analyzeAudio(filePath, PROJECT_ROOT);
  } catch (e) {
    console.log(`   ${tag}: audio skipped — ${e.message}`);
    return undefined;
  }
}

/** Font, weight, color and outline of the captions, from their crop sheet (small Gemini/Gemma image request). */
let stylePool = null;
async function textStylesFor(sheet, tag) {
  const keys = apiKeys();
  if (!sheet || !keys.length) return new Map();
  stylePool ??= new ModelKeyPool(TEXT_STYLE_MODELS, keys);
  try {
    const { value } = await runWithFallback({
      pool: stylePool,
      getStatus: (e) => (typeof e?.status === "number" ? e.status : undefined),
      isAbort: () => false,
      sleep,
      onEvent: () => {},
      run: async (a) => {
        const res = await new GoogleGenAI({ apiKey: a.key }).models.generateContent({
          model: a.model,
          contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: sheet } }, { text: TEXT_STYLE_INSTRUCTION }] }],
        });
        const styles = parseTextStyles(res.text ?? "");
        if (!styles.size) throw new Error("no font description in the reply");
        return styles;
      },
    });
    return value;
  } catch (e) {
    console.log(`   ${tag}: font description skipped — ${e.message}`);
    return new Map();
  }
}

/**
 * On-screen text with its placement, size and font, plus the camera cuts. Local OCR + PySceneDetect, then one
 * small image request for the fonts. Never throws (a failure just leaves it out).
 */
async function ocrFor(filePath, tag) {
  if (!ocrOn) return undefined;
  try {
    const vt = await readOnScreenText(filePath, PROJECT_ROOT);
    const styles = await textStylesFor(vt.fontSheet, tag);
    return { segments: fillMissingStyles(applyTextStyles(vt.segments, styles)), shots: vt.shots ?? undefined };
  } catch (e) {
    console.log(`   ${tag}: on-screen text skipped — ${e.message}`);
    return undefined;
  }
}

// ---------- mode 1: folder of videos ----------

async function runFolder() {
  const outDir = outArg ?? path.join(input, "prompts");
  fs.mkdirSync(outDir, { recursive: true });
  const videos = fs.readdirSync(input).filter((f) => VIDEO_EXT.has(path.extname(f).toLowerCase())).sort();
  const meta = loadMeta(outDir);
  meta.ocr ??= {};
  meta.audio ??= {};
  console.log(`${videos.length} videos  ·  model ${model}  ·  ${PARALLEL} at a time${ocrOn ? " + on-screen text" : ""}  ·  output ${outDir}\n`);
  const failed = [];
  let done = 0;
  let stopNote = null;
  const notStarted = await forEachParallel(videos, async (name, i, ctl) => {
    const txt = `${path.parse(name).name}.txt`;
    const tag = `[${i + 1}/${videos.length}] ${name}`;
    if (fs.existsSync(path.join(outDir, txt))) {
      console.log(`${tag}  — already done, skipping`);
      done++;
      return;
    }
    try {
      const t0 = Date.now();
      const file = path.join(input, name);
      const [r, vt, audio] = await Promise.all([promptFor(file), ocrFor(file, tag), audioFor(file, tag)]);
      const onScreen = vt?.segments;
      if (onScreen) meta.ocr[txt] = onScreen;
      if (vt?.shots) (meta.shots ??= {})[txt] = vt.shots;
      if (audio) meta.audio[txt] = audio;
      fs.writeFileSync(path.join(outDir, txt), formatPromptFile(r.text, meta.info[txt], onScreen, audio, vt?.shots), "utf8");
      (meta.models ??= {})[txt] = r.model;
      saveMeta(outDir, meta);
      done++;
      const ocrNote = onScreen ? ` · ${onScreen.length} on-screen text line${onScreen.length === 1 ? "" : "s"}` : "";
      console.log(`${tag}  ✓ ${((Date.now() - t0) / 1000).toFixed(0)}s · ${r.label}${r.videoOnly ? " (picture only, no audio)" : ""}${ocrNote}`);
    } catch (err) {
      if (isAllLimitsError(err)) {
        ctl.stop = true;
        stopNote ??= { err, tag };
        failed.push({ name, error: "not processed (out of quota)" });
        return;
      }
      failed.push({ name, error: err.message });
      console.log(`${tag}  ✗ ${err.message}`);
    }
  });
  for (const rest of notStarted) failed.push({ name: rest, error: "not processed (out of quota)" });
  if (stopNote) printDailyStop(stopNote.err, stopNote.tag, notStarted.length + 1, input);
  writeCombined(outDir, meta, videos.map((v) => `${path.parse(v).name}.txt`));
  return { done, total: videos.length, failed, outDir };
}

// ---------- modes 2 and 4: links file, or every reel of an Instagram account ----------

/**
 * Downloads, reads and writes the prompt for each reel link from `queue` (which may still be filling up). When the
 * free Gemini quota runs out, the rest still get downloaded and read locally ("pending"), so a later run only has
 * to write their prompts.
 */
async function runReels({ outDir, queue, listed = new Map(), resumeTarget, label }) {
  const videosDir = path.join(outDir, "videos");
  fs.mkdirSync(videosDir, { recursive: true });
  const meta = loadMeta(outDir);
  meta.ocr ??= {};
  meta.audio ??= {};
  meta.pending ??= {};
  const pendingBefore = Object.keys(meta.pending).length;
  console.log(
    `${label}  ·  model ${model}${lowRes ? " (low resolution)" : ""}  ·  ${PARALLEL} at a time${ocrOn ? " + on-screen text" : ""}${audioOn ? " + audio" : ""}  ·  output ${outDir}` +
      (pendingBefore ? `\n${pendingBefore} reel(s) already downloaded and read earlier only need their prompt.` : "") +
      "\n",
  );
  const failed = [];
  const order = [];
  const quota = { out: false, err: null, tag: null };
  let done = 0;
  let waiting = 0;
  const notStarted = await forEachParallel(queue, async (url, i, ctl) => {
    const total = queue.closed ? queue.items.length : `${queue.items.length}+`;
    const tag = `[${i + 1}/${total}] ${url}`;
    const existing = meta.byUrl[url];
    if (existing && fs.existsSync(path.join(outDir, existing)) && !meta.pending[url]) {
      order[i] = existing;
      done++;
      return;
    }
    if (quota.out && stopOnQuota) {
      ctl.stop = true;
      return;
    }
    try {
      const t0 = Date.now();
      const pend = meta.pending[url];
      let filePath;
      let info;
      if (pend && fs.existsSync(pend.file)) {
        ({ file: filePath, info } = pend);
      } else {
        let dl;
        try {
          dl = await downloadReel(url, videosDir);
        } catch (e) {
          // Instagram/TikTok sometimes refuse one request; one slower retry usually works.
          console.log(`   ${tag}: download failed (${e.message}), retrying in 10s`);
          await sleep(10_000);
          dl = await downloadReel(url, videosDir);
        }
        ({ filePath, info } = dl);
      }
      const code = info.id ?? url.match(/\/(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/)?.[1];
      info = withListedNumbers(info, listed.get(code));
      const tDl = ((Date.now() - t0) / 1000).toFixed(0);
      const txt = pend?.txt ?? `${safeName(`${info.account ?? info.platform}_${info.id ?? i + 1}`)}.txt`;
      const haveLocal = Boolean(pend?.local);
      // Account lookup, Gemini, OCR and audio don't depend on each other: run them together.
      const promptP = quota.out
        ? Promise.resolve(null)
        : promptFor(filePath).catch((e) => {
            if (!isAllLimitsError(e)) throw e;
            if (!quota.out) Object.assign(quota, { out: true, err: e, tag });
            return null;
          });
      const [{ info: full }, r, vt, audio] = await Promise.all([
        info.followers !== undefined ? { info } : addAccountStats(info),
        promptP,
        haveLocal ? { segments: meta.ocr[txt], shots: meta.shots?.[txt] } : ocrFor(filePath, tag),
        haveLocal ? meta.audio[txt] : audioFor(filePath, tag),
      ]);
      const onScreen = vt?.segments;
      meta.info[txt] = full;
      if (onScreen) meta.ocr[txt] = onScreen;
      if (vt?.shots) (meta.shots ??= {})[txt] = vt.shots;
      if (audio) meta.audio[txt] = audio;
      const fmt = (n, lbl) => n !== undefined && `${n.toLocaleString("en-US")} ${lbl}`;
      const stats = [fmt(full.views, "views"), fmt(full.likes, "likes"), fmt(full.comments, "comments")].filter(Boolean).join(", ");
      const ocrNote = onScreen ? ` · ${onScreen.length} text line${onScreen.length === 1 ? "" : "s"}` : "";
      if (!r) {
        meta.pending[url] = { file: filePath, info: full, txt, local: true };
        saveMeta(outDir, meta);
        waiting++;
        if (stopOnQuota) ctl.stop = true;
        console.log(`${tag}  ⏸ @${full.account ?? "?"}${stats ? ` (${stats})` : ""} · downloaded and read in ${((Date.now() - t0) / 1000).toFixed(0)}s; prompt waits for Gemini quota`);
        return;
      }
      fs.writeFileSync(path.join(outDir, txt), formatPromptFile(r.text, full, onScreen, audio, vt?.shots), "utf8");
      meta.byUrl[url] = txt;
      delete meta.pending[url];
      (meta.models ??= {})[txt] = r.model;
      saveMeta(outDir, meta);
      order[i] = txt;
      done++;
      console.log(`${tag}  ✓ @${full.account ?? "?"}${stats ? ` (${stats})` : ""} · ${pend ? "saved video" : `download ${tDl}s`} · total ${((Date.now() - t0) / 1000).toFixed(0)}s · ${r.label}${r.videoOnly ? " (picture only)" : ""}${ocrNote}`);
      if (full.accountNote && i === 0) console.log(`   account stats: ${full.accountNote}`);
    } catch (err) {
      failed.push({ name: url, error: err.message });
      console.log(`${tag}  ✗ ${err.message}`);
    }
  });
  for (const rest of notStarted) failed.push({ name: rest, error: "not processed (out of quota)" });
  if (quota.out) {
    console.log(`\n${quota.tag}: ${quota.err.message}`);
    console.log(
      `Gemini's free quota ran out. ${waiting} reel(s) were still downloaded and read; their prompts are written on the next run ` +
        `(add another key to GEMINI_API_KEYS in .env.local, or run again after the daily reset):\n  corepack pnpm batch ${resumeTarget}${outArg ? ` "${outArg}"` : ""}`,
    );
  }
  writeCombined(outDir, meta, order.filter(Boolean));
  return { done, total: queue.items.length, failed, outDir, waiting };
}

async function runLinks() {
  const outDir = outArg ?? path.join(path.dirname(input), "prompts");
  fs.mkdirSync(outDir, { recursive: true });
  const { links, skipped } = extractLinks(fs.readFileSync(input, "utf8"));
  if (skipped.length) console.log(`Skipping ${skipped.length} non-TikTok/Instagram link(s): ${skipped.join(", ")}`);
  const queue = Object.assign(new WorkQueue(), { items: links, closed: true });
  return runReels({ outDir, queue, resumeTarget: `"${input}"`, label: `${links.length} links` });
}

/** Every reel of an Instagram account: the list streams in (12 per request) while the first reels are processed. */
async function runAccount() {
  const outDir = outArg ?? path.join(process.cwd(), "accounts", account);
  fs.mkdirSync(outDir, { recursive: true });
  const listFile = path.join(outDir, "reels-list.json");
  const queue = new WorkQueue();
  const listed = new Map();
  const add = (r) => {
    if (listed.has(r.code)) return;
    listed.set(r.code, r);
    queue.push(r.url);
  };
  let saved = null;
  try {
    saved = JSON.parse(fs.readFileSync(listFile, "utf8"));
  } catch {
    // first run
  }
  const fresh = saved && !relist && Date.now() - saved.listedAt < 24 * 3600 * 1000 && (!LIMIT || saved.reels.length >= LIMIT);
  let listing;
  if (fresh) {
    for (const r of LIMIT ? saved.reels.slice(0, LIMIT) : saved.reels) add(r);
    queue.close();
    console.log(`Reel list of @${account} from ${new Date(saved.listedAt).toLocaleString()} (${saved.reels.length} reels; --relist to refresh).`);
    listing = Promise.resolve();
  } else {
    console.log(`Listing @${account}'s reels with their views, likes and comments (12 per request, paced for Instagram)…`);
    const t0 = Date.now();
    let lastLog = 0;
    listing = listAccountReels(
      account,
      (r) => {
        add(r);
        if (listed.size - lastLog >= 120) {
          lastLog = listed.size;
          console.log(`   list: ${listed.size} reels so far`);
        }
      },
      { limit: LIMIT || undefined, projectRoot: PROJECT_ROOT },
    )
      .then((n) => console.log(`   list: all ${n} reels of @${account} in ${Math.round((Date.now() - t0) / 1000)}s`))
      .catch((e) => console.log(`   list stopped after ${listed.size} reels: ${e.message}`))
      .finally(() => {
        if (listed.size) fs.writeFileSync(listFile, JSON.stringify({ account, listedAt: Date.now(), reels: [...listed.values()] }, null, 2), "utf8");
        queue.close();
      });
  }
  const result = await runReels({
    outDir,
    queue,
    listed,
    resumeTarget: `--account ${account}${LIMIT ? ` --limit ${LIMIT}` : ""}${lowRes ? " --low-res" : ""}`,
    label: `@${account}`,
  });
  await listing;
  return result;
}

// ---------- mode 3: add details to existing prompts ----------

async function runEnrich() {
  const outDir = input;
  const videoDir = path.dirname(path.resolve(outDir)); // where the original videos usually are
  const meta = loadMeta(outDir);
  const txts = fs.readdirSync(outDir).filter((f) => f.endsWith(".txt") && f !== ALL_FILE).sort();
  console.log(
    `${txts.length} prompt files  ·  reel details (yt-dlp) + account stats (instaloader)${ocrOn ? " + on-screen text (RapidOCR)" : ""}${audioOn ? " + audio (PANNs, Whisper)" : ""}, no Gemini calls\n`,
  );
  meta.flags ??= {};
  const failed = [];
  let done = 0;
  // Several reels at once: Instagram requests are spaced out by the shared limiter (app/lib/server/limit.ts),
  // and the OCR / audio workers cap the CPU work.
  await forEachParallel(txts, async (f, i) => {
    const tag = `[${i + 1}/${txts.length}] ${f}`;
    const base = f.replace(/\.txt$/, "");
    const text = fs.readFileSync(path.join(outDir, f), "utf8");
    // Instagram downloads are usually named <account>_<11-char shortcode>.
    const m = base.match(/^(.+)_([A-Za-z0-9_-]{11})$/);
    if (!m) {
      failed.push({ name: f, error: "can't tell which reel this is from the file name" });
      console.log(`${tag}  ✗ can't tell which reel this is from the file name`);
      return;
    }
    const url = `https://www.instagram.com/reel/${m[2]}/`;
    const prev = meta.info[f];
    const flags = (meta.flags[f] ??= {
      reel: prev?.likes !== undefined || prev?.comments !== undefined, // filled by an earlier --enrich
      account: false,
    });
    // With your Instagram login (instagram-cookies.txt), fetch the reel once more for its views.
    const loggedIn = !!instagramCookiesFile();
    if (loggedIn && !flags.loginViews && prev?.views === undefined) flags.reel = false;
    // Audio read before song recognition existed: listen again for the song's name.
    const oldAudio = meta.audio?.[f];
    if (flags.audio && oldAudio && oldAudio.song === undefined && !oldAudio.noAudio) flags.audio = false;
    if (flags.reel && flags.account && (flags.textStyle || !ocrOn) && (flags.audio || !audioOn)) {
      // Nothing new to fetch, but re-export so the file follows the current format.
      fs.writeFileSync(path.join(outDir, f), formatPromptFile(promptFromFile(text), meta.info[f], meta.ocr?.[f], meta.audio?.[f], meta.shots?.[f]), "utf8");
      console.log(`${tag}  — already has details (re-exported)`);
      done++;
      return;
    }
    let info = prev ?? { url, platform: "instagram", account: m[1] };
    const problems = [];

    // On-screen text/cuts and audio read the local video: they don't need the reel details, so they start now
    // and run while the details are fetched (and alongside each other, in separate workers).
    const localWork = Promise.all([
      (async () => {
        // 3) On-screen text (placement, size, font) and camera cuts from the local copy of the video.
        if (ocrOn && !flags.textStyle) {
          const local = path.join(videoDir, `${base}.mp4`);
          if (fs.existsSync(local)) {
            const vt = await ocrFor(local, f);
            if (vt) {
              (meta.ocr ??= {})[f] = vt.segments;
              if (vt.shots) (meta.shots ??= {})[f] = vt.shots;
              flags.ocr = true;
              // Done when the fonts were described (or there's no text to describe).
              flags.textStyle = vt.segments.every((s) => (s.blocks ?? []).every((b) => b.style));
              if (!flags.textStyle) problems.push("fonts: not described this time (Gemini limit?), re-run to add them");
            }
          } else {
            flags.ocr = flags.textStyle = true; // no local video to read
          }
        }
      })(),
      (async () => {
        // 4) Voice, music and sound effects from the local copy of the video (PANNs + faster-whisper + librosa).
        if (audioOn && !flags.audio) {
          const local = path.join(videoDir, `${base}.mp4`);
          if (fs.existsSync(local)) {
            const a = await audioFor(local, f);
            if (a) {
              (meta.audio ??= {})[f] = a;
              flags.audio = true;
            }
          } else {
            flags.audio = true; // no local video to listen to
          }
        }
      })(),
    ]);

    // 1) Reel details (likes, comments, caption...) with yt-dlp.
    if (!flags.reel) {
      try {
        let fetched;
        try {
          fetched = await fetchReelInfo(url);
        } catch (e) {
          console.log(`   reel lookup failed (${e.message.slice(0, 80)}…), retrying in 10s`);
          await sleep(10_000);
          fetched = await fetchReelInfo(url);
        }
        // Keep what's already known (followers, posts…) when this lookup doesn't have it.
        info = { ...info, ...Object.fromEntries(Object.entries(fetched).filter(([, v]) => v !== undefined)) };
        flags.reel = true;
        if (loggedIn) flags.loginViews = true;
      } catch (e) {
        problems.push(`reel: ${e.message}`);
      }
      if (info.duration === undefined) {
        const local = path.join(videoDir, `${base}.mp4`);
        if (fs.existsSync(local)) info.duration = await probeDuration(local);
      }
    }

    // 2) Account stats (followers, latest post) with instaloader — cached per account.
    if (!flags.account) {
      const r = await addAccountStats(info);
      info = r.info;
      flags.account = r.ok;
      if (!r.ok) problems.push(`account: ${info.accountNote}`);
    }
    // A deleted / renamed account explains the missing reel; no point retrying it next run.
    if (!flags.reel && /not found/i.test(info.accountNote ?? "")) {
      problems.splice(0, problems.length, `@${info.account} no longer exists on Instagram (deleted or renamed), so its reel can't be read.`);
      flags.reel = true;
    }

    await localWork; // on-screen text and audio, started at the beginning

    fs.writeFileSync(path.join(outDir, f), formatPromptFile(promptFromFile(text), info, meta.ocr?.[f], meta.audio?.[f], meta.shots?.[f]), "utf8");
    meta.info[f] = info;
    meta.byUrl[url] = f;
    saveMeta(outDir, meta);
    const fmt = (n, label) => (n !== undefined ? `${n.toLocaleString("en-US")} ${label}` : null);
    const summary = [
      fmt(info.followers, "followers"),
      info.latestPostDate && `latest post ${info.latestPostDate}`,
      fmt(info.likes, "likes"),
      meta.ocr?.[f] && `${meta.ocr[f].length} on-screen text lines`,
      meta.shots?.[f] && `${meta.shots[f].length} shots`,
      meta.audio?.[f] && `audio: ${[meta.audio[f].music ? `music${meta.audio[f].music.bpm ? ` ${meta.audio[f].music.bpm} BPM` : ""}` : "no music", `${meta.audio[f].voice.length} voice lines`, `${meta.audio[f].effects.length} effects`, meta.audio[f].song && `song ${meta.audio[f].song.title}${meta.audio[f].song.artist ? ` by ${meta.audio[f].song.artist}` : ""}`].filter(Boolean).join(", ")}`,
    ].filter(Boolean).join(" · ");
    if (problems.length) {
      failed.push({ name: f, error: problems.join(" | ") });
      console.log(`${tag}  ⚠ @${info.account}${summary ? ` · ${summary}` : ""}\n   ${problems.join("\n   ")}`);
    } else {
      done++;
      console.log(`${tag}  ✓ @${info.account} · ${summary}`);
    }
  });
  writeCombined(outDir, meta);
  return { done, total: txts.length, failed, outDir };
}

// ---------- main ----------

const t0 = Date.now();
const result = enrich ? await runEnrich() : account ? await runAccount() : linksMode ? await runLinks() : await runFolder();
closeAllPools(); // the OCR / audio workers would otherwise keep the script running
const csv = fs.existsSync(path.join(result.outDir, CSV_FILE)) ? ` and ${path.join(result.outDir, CSV_FILE)}` : "";
console.log(`\nDone: ${result.done}/${result.total} in ${Math.round((Date.now() - t0) / 1000)}s. Combined file: ${path.join(result.outDir, ALL_FILE)}${csv}${result.waiting ? `\n${result.waiting} more were downloaded and read; their prompts wait for Gemini quota (run the same command again).` : ""}`);
if (result.failed.length) {
  console.log(`Failed (${result.failed.length}) — run the same command again to retry just these:`);
  for (const f of result.failed) console.log(`  - ${f.name}: ${f.error}`);
  process.exitCode = 1;
}
