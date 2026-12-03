"use client";

// History: every prompt this tool has made, kept in the browser (IndexedDB) even after the work queue is cleared.
// Entries come from the app (each finished video) and from batch-script folders (imported). Old entries can be
// updated later with details the tool learned to read since (views, comments, hashtags, caption look, cuts,
// audio…). Videos are kept too (files store, key "h:<id>") so on-screen text, cuts and audio can be re-read.

import { getValue, saveFile, setValue } from "./persist";
import { idFromUrl, parseReelHeader, splitAllPrompts, type AudioAnalysis, type OnScreenSegment, type ReelInfo, type Shot } from "./reel-format";

export interface HistoryEntry {
  id: string;
  /** File-name style title: "<account>_<id>" or the video's name. */
  title: string;
  link?: string;
  info?: ReelInfo;
  prompt: string;
  onScreen?: OnScreenSegment[];
  shots?: Shot[];
  audio?: AudioAnalysis;
  model?: string;
  source: "app" | "import";
  createdAt: number;
  updatedAt: number;
  /** When the details were last refreshed from the platform. */
  detailsAt?: number;
  hasFile: boolean;
  /** Why the reel can't be fetched any more (deleted or hidden on the platform), once an update found out. */
  unavailable?: string;
}

/** The reel's link: the saved one, or rebuilt from its details (some imported prompts kept only those). */
export function entryLink(e: Pick<HistoryEntry, "link" | "info" | "title">): string | undefined {
  if (e.link) return e.link;
  const i = e.info;
  if (i?.url && /instagram\.com|tiktok\.com/i.test(i.url)) return i.url;
  if (i?.platform === "instagram" && i.id) return `https://www.instagram.com/reel/${i.id}/`;
  if (i?.platform === "tiktok" && i.id && i.account) return `https://www.tiktok.com/@${i.account}/video/${i.id}`;
  // Batch-script names are <account>_<Instagram shortcode> (11 characters), e.g. akely.lighting_DfdBrFHBkEc.
  const m = e.title.match(/_([A-Za-z0-9_-]{11})$/);
  if (m && (!i || i.platform === "instagram")) return `https://www.instagram.com/reel/${m[1]}/`;
  return undefined;
}

/** Whether an update can add anything: a saved video to read, or a link to a reel that's still up. */
export function canUpdate(e: HistoryEntry): boolean {
  return e.hasFile || (!!entryLink(e) && !e.unavailable);
}

/** Error text that means the reel itself is gone (see friendlyYtDlpError in app/lib/server/ytdlp.ts). */
export const isReelGone = (message: string) => /no longer available|unavailable or was removed/i.test(message);

export type MissingDetail = "stats" | "views" | "account" | "text" | "font" | "cuts" | "audio" | "song";

export const MISSING_LABEL: Record<MissingDetail, string> = {
  stats: "likes/comments",
  views: "views",
  account: "followers",
  text: "on-screen text",
  font: "text look",
  cuts: "cuts",
  audio: "audio",
  song: "song name",
};

/** What an entry lacks compared with what the tool reads today. */
export function missingDetails(e: HistoryEntry): MissingDetail[] {
  const out: MissingDetail[] = [];
  const i = e.info;
  const gone = /not found/i.test(i?.accountNote ?? "") || !!e.unavailable;
  const link = entryLink(e);
  if (link && (!i || (i.likes === undefined && i.comments === undefined) || i.description === undefined) && !gone) out.push("stats");
  if (link && i && i.views === undefined && !gone) out.push("views");
  if (i?.platform === "instagram" && i.account && i.followers === undefined && !gone) out.push("account");
  if (!e.onScreen) out.push("text");
  else if (e.onScreen.some((s) => !s.blocks || s.blocks.some((b) => !b.style))) out.push("font");
  if (!e.shots) out.push("cuts");
  if (!e.audio) out.push("audio");
  else if (e.audio.song === undefined && !e.audio.noAudio) out.push("song");
  return out;
}

export const linkKey = (url: string) => `link:${url.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase()}`;

/** The same reel can be saved as /reel/ID, /reels/ID or /p/ID: match on the platform's id. */
const reelId = (url?: string) => (url ? idFromUrl(url) : undefined);
const sameReel = (a: { id: string; link?: string }, b: { id: string; link?: string }) =>
  a.id === b.id || (!!reelId(a.link) && reelId(a.link) === reelId(b.link));

const definedOnly = <T extends object>(o?: T): Partial<T> =>
  Object.fromEntries(Object.entries(o ?? {}).filter(([, v]) => v !== undefined)) as Partial<T>;

/** `over`'s known values on top of `base` (a missing value never erases a known one). */
function mergeInfo(base?: ReelInfo, over?: ReelInfo): ReelInfo | undefined {
  if (!base && !over) return undefined;
  return { ...definedOnly(base), ...definedOnly(over) } as ReelInfo;
}
export const fileKey = (id: string) => `h:${id}`;

/** The (empty) history seen while rendering on the server; one constant so React can compare it. */
const NO_HISTORY: HistoryEntry[] = [];
export const noHistory = () => NO_HISTORY;

// ---------- the store (one copy in memory, saved after every change) ----------

const KEY = "history";
let entries: HistoryEntry[] = [];
let loaded: Promise<void> | null = null;
const listeners = new Set<() => void>();
let saveChain: Promise<void> = Promise.resolve();

function emit() {
  for (const l of listeners) l();
}
function persist() {
  const snapshot = entries;
  saveChain = saveChain.then(() => setValue(KEY, snapshot));
}

export const historyStore = {
  load(): Promise<void> {
    loaded ??= getValue<HistoryEntry[]>(KEY).then((v) => {
      // Keep anything added before loading finished.
      const added = entries;
      entries = [...(v ?? []).filter((e) => !added.some((a) => a.id === e.id)), ...added];
      emit();
    });
    return loaded;
  },
  getAll(): HistoryEntry[] {
    return entries;
  },
  subscribe(l: () => void): () => void {
    listeners.add(l);
    return () => listeners.delete(l);
  },
  get(id: string): HistoryEntry | undefined {
    return entries.find((e) => e.id === id);
  },
  /** Adds or updates entries (matched by id); newer values win, details already known are kept. */
  async upsert(
    list: (Partial<HistoryEntry> & { id: string })[],
    files?: Map<string, File>,
    opts: { fillOnly?: boolean } = {},
  ): Promise<number> {
    await historyStore.load();
    let added = 0;
    const next = [...entries];
    const finalId = new Map<string, string>();
    for (const e of list) {
      const i = next.findIndex((x) => sameReel(x, e));
      const defined = definedOnly(e) as Partial<HistoryEntry>;
      finalId.set(e.id, i >= 0 ? next[i].id : e.id);
      if (i >= 0) {
        const old = next[i];
        // Imports only fill gaps (an old file shouldn't undo newer numbers); the app's own results replace.
        const merged: HistoryEntry = opts.fillOnly
          ? ({ ...defined, ...definedOnly(old), prompt: old.prompt || defined.prompt || "", info: mergeInfo(defined.info, old.info) } as HistoryEntry)
          : ({ ...old, ...defined, info: mergeInfo(old.info, defined.info) } as HistoryEntry);
        next[i] = { ...merged, id: old.id, source: old.source, createdAt: Math.min(old.createdAt, defined.createdAt ?? old.createdAt), updatedAt: Date.now() };
      } else {
        added++;
        next.unshift({ source: "app", createdAt: Date.now(), hasFile: false, title: e.id, prompt: "", ...defined, updatedAt: Date.now() } as HistoryEntry);
      }
    }
    entries = next;
    emit();
    persist();
    for (const [inputId, file] of files ?? []) {
      const id = finalId.get(inputId) ?? inputId;
      if (historyStore.get(id)?.hasFile) continue;
      if (await saveFile(fileKey(id), file)) historyStore.patch(id, { hasFile: true });
    }
    return added;
  },
  patch(id: string, p: Partial<HistoryEntry>) {
    entries = entries.map((e) => (e.id === id ? { ...e, ...p, updatedAt: Date.now() } : e));
    emit();
    persist();
  },
  remove(ids: string[]) {
    entries = entries.filter((e) => !ids.includes(e.id));
    emit();
    persist();
  },
};

// ---------- importing prompt files ----------

const VIDEO_EXT = /\.(mp4|mov|webm|avi|wmv|3gp|mkv)$/i;
const SCENE_LINE = /^\s*\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s*s\s*:/m;

interface BatchMeta {
  byUrl?: Record<string, string>;
  info?: Record<string, ReelInfo>;
  ocr?: Record<string, OnScreenSegment[]>;
  audio?: Record<string, AudioAnalysis>;
  shots?: Record<string, Shot[]>;
  models?: Record<string, string>;
}

/**
 * Turns picked files into history entries. Accepts any mix of:
 * - prompt .txt files from the batch script, with the details saved next to them in .reels.json;
 * - ALL_PROMPTS.txt files downloaded from the app or written by the batch script (split into one entry per
 *   video, with the link, numbers and description read back from each section);
 * - the videos themselves (kept with their prompt so on-screen text, cuts and audio can be read later).
 * The same reel found in several files becomes one entry: the most detailed / newest copy wins.
 */
export async function entriesFromFiles(
  files: File[],
  promptFromFile: (text: string) => string,
): Promise<{ entries: HistoryEntry[]; videos: Map<string, File>; skipped: number }> {
  const rel = (f: File) => ((f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name).replace(/\\/g, "/");
  const dirOf = (p: string) => p.slice(0, p.lastIndexOf("/") + 1);
  const metas = new Map<string, BatchMeta>();
  for (const f of files.filter((f) => f.name === ".reels.json")) {
    try {
      metas.set(dirOf(rel(f)), JSON.parse(await f.text()));
    } catch {
      // unreadable: prompts still import without their details
    }
  }
  const videos = files.filter((f) => VIDEO_EXT.test(f.name));
  // Individual prompt files first (they carry the most detail), then combined files; newest first within each.
  const txts = files
    .filter((f) => /\.txt$/i.test(f.name) && !/^_log_/.test(f.name) && !/cookies/i.test(f.name))
    .sort((a, b) => Number(/^ALL_PROMPTS/i.test(a.name)) - Number(/^ALL_PROMPTS/i.test(b.name)) || b.lastModified - a.lastModified);

  const byKey = new Map<string, HistoryEntry>();
  const outVideos = new Map<string, File>();
  let skipped = 0;
  const add = (e: HistoryEntry) => {
    const key = reelId(e.link) ?? e.id;
    const old = byKey.get(key);
    if (!old) return void byKey.set(key, e);
    // Keep the first (more detailed / newer) copy; fill its gaps from this one.
    byKey.set(key, {
      ...definedOnly(e),
      ...definedOnly(old),
      info: mergeInfo(e.info, old.info),
      createdAt: Math.min(old.createdAt, e.createdAt),
    } as HistoryEntry);
  };

  for (const t of txts) {
    const raw = await t.text();
    const sections = /^={5,} .+ ={5,}$/m.test(raw) ? splitAllPrompts(raw) : [{ title: t.name.replace(/\.txt$/i, ""), text: raw }];
    const single = sections.length === 1 && !/^ALL_PROMPTS/i.test(t.name);
    const meta = single ? (metas.get(dirOf(rel(t))) ?? {}) : {};
    for (const sec of sections) {
      const prompt = promptFromFile(sec.text);
      // A prompt has time-coded scenes ("0-3s: …"); anything else isn't one.
      if (!SCENE_LINE.test(prompt)) {
        skipped++;
        continue;
      }
      const name = single ? t.name : `${sec.title}.txt`;
      const info = mergeInfo(parseReelHeader(sec.text), meta.info?.[name]);
      const link = info?.url ?? Object.entries(meta.byUrl ?? {}).find(([, v]) => v === name)?.[0];
      const id = link ? linkKey(link) : `file:${sec.title.toLowerCase()}`;
      const video =
        videos.find((v) => v.name.replace(VIDEO_EXT, "") === sec.title) ??
        (info?.id ? videos.find((v) => v.name.includes(info.id!)) : undefined);
      if (video) outVideos.set(reelId(link) ?? id, video);
      add({
        id,
        title: sec.title,
        link,
        info,
        prompt,
        onScreen: meta.ocr?.[name],
        shots: meta.shots?.[name],
        audio: meta.audio?.[name],
        model: meta.models?.[name],
        source: "import",
        createdAt: t.lastModified || Date.now(),
        updatedAt: Date.now(),
        hasFile: false,
      });
    }
  }
  const entries = [...byKey.values()];
  const videosById = new Map<string, File>();
  for (const e of entries) {
    const v = outVideos.get(reelId(e.link) ?? e.id);
    if (v) videosById.set(e.id, v);
  }
  return { entries, videos: videosById, skipped };
}
