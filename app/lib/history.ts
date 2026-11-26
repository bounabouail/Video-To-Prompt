"use client";

// History: every prompt this tool has made, kept in the browser (IndexedDB) even after the work queue is cleared.
// Entries come from the app (each finished video) and from batch-script folders (imported). Old entries can be
// updated later with details the tool learned to read since (views, comments, hashtags, caption look, cuts,
// audio…). Videos are kept too (files store, key "h:<id>") so on-screen text, cuts and audio can be re-read.

import { getValue, saveFile, setValue } from "./persist";
import type { AudioAnalysis, OnScreenSegment, ReelInfo, Shot } from "./reel-format";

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
}

export type MissingDetail = "stats" | "views" | "account" | "text" | "font" | "cuts" | "audio";

export const MISSING_LABEL: Record<MissingDetail, string> = {
  stats: "likes/comments",
  views: "views",
  account: "followers",
  text: "on-screen text",
  font: "text look",
  cuts: "cuts",
  audio: "audio",
};

/** What an entry lacks compared with what the tool reads today. */
export function missingDetails(e: HistoryEntry): MissingDetail[] {
  const out: MissingDetail[] = [];
  const i = e.info;
  const gone = /not found/i.test(i?.accountNote ?? "");
  if (e.link && (!i || (i.likes === undefined && i.comments === undefined) || i.description === undefined) && !gone) out.push("stats");
  if (e.link && i && i.views === undefined && !gone) out.push("views");
  if (i?.platform === "instagram" && i.account && i.followers === undefined && !gone) out.push("account");
  if (!e.onScreen) out.push("text");
  else if (e.onScreen.some((s) => !s.blocks || s.blocks.some((b) => !b.style))) out.push("font");
  if (!e.shots) out.push("cuts");
  if (!e.audio) out.push("audio");
  return out;
}

export const linkKey = (url: string) => `link:${url.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase()}`;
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
    for (const e of list) {
      const i = next.findIndex((x) => x.id === e.id);
      const defined = Object.fromEntries(Object.entries(e).filter(([, v]) => v !== undefined)) as Partial<HistoryEntry>;
      if (i >= 0) {
        const old = next[i];
        // Imports only fill gaps (an old file shouldn't undo newer numbers); the app's own results replace.
        const merged: HistoryEntry = opts.fillOnly
          ? {
              ...defined,
              ...Object.fromEntries(Object.entries(old).filter(([, v]) => v !== undefined)),
              prompt: defined.prompt ?? old.prompt,
              info: old.info || defined.info ? ({ ...defined.info, ...old.info } as ReelInfo) : undefined,
            } as HistoryEntry
          : { ...old, ...defined, info: old.info || defined.info ? ({ ...old.info, ...defined.info } as ReelInfo) : undefined };
        next[i] = { ...merged, id: old.id, source: old.source, createdAt: old.createdAt, updatedAt: Date.now() };
      } else {
        added++;
        next.unshift({ source: "app", createdAt: Date.now(), hasFile: false, title: e.id, prompt: "", ...defined, updatedAt: Date.now() } as HistoryEntry);
      }
    }
    entries = next;
    emit();
    persist();
    for (const [id, file] of files ?? []) {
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

// ---------- importing a batch-script folder ----------

const VIDEO_EXT = /\.(mp4|mov|webm|avi|wmv|3gp|mkv)$/i;

interface BatchMeta {
  byUrl?: Record<string, string>;
  info?: Record<string, ReelInfo>;
  ocr?: Record<string, OnScreenSegment[]>;
  audio?: Record<string, AudioAnalysis>;
  shots?: Record<string, Shot[]>;
  models?: Record<string, string>;
}

/**
 * Turns the files of a picked folder (a batch output folder, or the folder of videos with its prompts/ inside)
 * into history entries: each prompt .txt with the details saved in .reels.json, and its video when it's there.
 */
export async function entriesFromFolder(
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
  const txts = files.filter((f) => f.name.endsWith(".txt") && !/^(ALL_PROMPTS|_log_)/.test(f.name) && !/cookies/i.test(f.name));
  const out: HistoryEntry[] = [];
  const outVideos = new Map<string, File>();
  let skipped = 0;
  for (const t of txts) {
    const text = await t.text();
    const prompt = promptFromFile(text);
    // A prompt has time-coded scenes ("0-3s: …"); anything else in the folder isn't one.
    if (!/^\s*\d+(?:\.\d+)?\s*[-–]\s*\d+(?:\.\d+)?\s*s\s*:/m.test(prompt)) {
      skipped++;
      continue;
    }
    const meta = metas.get(dirOf(rel(t))) ?? {};
    const base = t.name.replace(/\.txt$/, "");
    const info = meta.info?.[t.name];
    const link = info?.url ?? Object.entries(meta.byUrl ?? {}).find(([, v]) => v === t.name)?.[0];
    const id = link ? linkKey(link) : `file:${base.toLowerCase()}`;
    const video =
      videos.find((v) => v.name.replace(VIDEO_EXT, "") === base) ??
      (info?.id ? videos.find((v) => v.name.includes(info.id!)) : undefined);
    if (video) outVideos.set(id, video);
    out.push({
      id,
      title: base,
      link,
      info,
      prompt,
      onScreen: meta.ocr?.[t.name],
      shots: meta.shots?.[t.name],
      audio: meta.audio?.[t.name],
      model: meta.models?.[t.name],
      source: "import",
      createdAt: t.lastModified || Date.now(),
      updatedAt: Date.now(),
      hasFile: false,
    });
  }
  return { entries: out, videos: outVideos, skipped };
}
