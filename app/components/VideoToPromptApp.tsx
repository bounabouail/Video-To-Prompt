"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  Bookmark,
  Calendar,
  Check,
  ChevronDown,
  Circle,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Heart,
  Link2,
  Loader2,
  MessageCircle,
  Play,
  RefreshCw,
  RotateCcw,
  Settings,
  Share2,
  Square,
  Trash2,
  Upload,
  Users,
  X,
} from "lucide-react";

function GithubIcon({ size = 18 }: { size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="currentColor"
      aria-hidden="true"
    >
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61-.546-1.385-1.335-1.755-1.335-1.755-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.4 3-.405 1.02.005 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}
import {
  STEPS_BY_PATH,
  generatePromptFromVideo,
  isAbortError,
  isDailyQuotaError,
  uploadPathFor,
  type ProgressEvent,
  type Step,
  type UploadPath,
} from "../lib/gemini";
import {
  DEFAULT_MODEL,
  SUPPORTED_MODELS,
  loadApiKey,
  loadModel,
  saveApiKey,
  saveModel,
} from "../lib/storage";
import {
  detectPlatform,
  extractLinks,
  formatAllPrompts,
  formatPromptFile,
  formatReelsCsv,
  idFromUrl,
  type ReelInfo,
} from "../lib/reel-format";
import { ApiKeyDialog } from "./ApiKeyDialog";

const SEEGEN_BASE = "https://seegen.ai/app";
const UTM_PARAMS = {
  utm_source: "imooooc",
  utm_medium: "referral",
  utm_campaign: "video-to-prompt",
} as const;
const GITHUB_URL = "https://github.com/imooooc/video-to-prompt";

const VIDEO_EXTENSIONS = [".mp4", ".mov", ".webm", ".avi", ".wmv", ".3gp", ".mkv", ".mpeg", ".mpg", ".flv"];
const MAX_BYTES = 1.9 * 1024 * 1024 * 1024; // 1.9GB — Gemini free tier hard limit is 2GB
const PAUSE_BETWEEN_MS = 1500; // small gap between videos to stay under free-tier per-minute limits

// ---------- helpers ----------

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, "0")}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

function baseName(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}

function isVideoFile(f: File): boolean {
  if (f.type.startsWith("video/")) return true;
  const lower = f.name.toLowerCase();
  return VIDEO_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function downloadText(filename: string, text: string, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function seegenLink(prompt: string): string {
  return `${SEEGEN_BASE}?${new URLSearchParams({ prompt, ...UTM_PARAMS }).toString()}`;
}

/** Steps shown in the UI: the Gemini steps, plus downloading the reel for link items. */
type UiStep = Step | "fetching";

const STEP_LABEL: Record<UiStep, string> = {
  fetching: "Download reel",
  reading: "Read video",
  uploading: "Upload to Gemini",
  processing: "Gemini processing",
  generating: "Write prompt",
};

const RETRY_REASON: Record<number, string> = {
  429: "rate limited",
  500: "server error",
  503: "overloaded",
  504: "timed out",
};

// ---------- queue model ----------

type ItemStatus = "queued" | "running" | "done" | "failed" | "stopped";

interface RetryInfo {
  status: number;
  attempt: number;
  maxAttempts: number;
  retryAt: number;
}

interface QueueItem {
  id: string;
  /** Display name: the file name, or for links the platform + reel id until it is downloaded. */
  name: string;
  /** The video. For link items it is set once the reel has been downloaded. */
  file?: File;
  previewUrl?: string;
  /** Original TikTok / Instagram link, for link items. */
  link?: string;
  /** Public reel details (views, likes…), for link items. */
  info?: ReelInfo;
  path: UploadPath;
  status: ItemStatus;
  step?: UiStep;
  stepStarts: Partial<Record<UiStep, number>>;
  stepEnds: Partial<Record<UiStep, number>>;
  readPercent?: number;
  checks?: number;
  retry?: RetryInfo;
  attempt: number;
  startedAt?: number;
  finishedAt?: number;
  prompt?: string;
  error?: string;
}

function freshRunState(): Partial<QueueItem> {
  return {
    step: undefined,
    stepStarts: {},
    stepEnds: {},
    readPercent: undefined,
    checks: undefined,
    retry: undefined,
    attempt: 1,
    startedAt: undefined,
    finishedAt: undefined,
    prompt: undefined,
    error: undefined,
  };
}

type UiEvent = ProgressEvent | { type: "step"; step: "fetching"; percent?: undefined; checks?: undefined };

function applyEvent(item: QueueItem, ev: UiEvent, now: number): QueueItem {
  switch (ev.type) {
    case "start":
      return { ...item, path: ev.path };
    case "step": {
      const next: QueueItem = { ...item, retry: undefined };
      if (item.step !== ev.step) {
        if (item.step) next.stepEnds = { ...item.stepEnds, [item.step]: now };
        next.stepStarts = { ...item.stepStarts, [ev.step]: item.stepStarts[ev.step] ?? now };
        next.step = ev.step;
      }
      if (ev.percent !== undefined) next.readPercent = ev.percent;
      if (ev.checks !== undefined) next.checks = ev.checks;
      return next;
    }
    case "retry":
      return {
        ...item,
        attempt: ev.attempt,
        retry: { status: ev.status, attempt: ev.attempt, maxAttempts: ev.maxAttempts, retryAt: ev.retryAt },
      };
    case "done":
      return {
        ...item,
        retry: undefined,
        stepEnds: item.step ? { ...item.stepEnds, [item.step]: now } : item.stepEnds,
        step: undefined,
      };
  }
}

function stepsFor(item: QueueItem): UiStep[] {
  return item.link ? ["fetching", ...STEPS_BY_PATH[item.path]] : STEPS_BY_PATH[item.path];
}

const PLATFORM_LABEL = { tiktok: "TikTok", instagram: "Instagram", other: "Link" } as const;

function linkLabel(url: string): string {
  return `${PLATFORM_LABEL[detectPlatform(url)]} · ${idFromUrl(url) ?? url.replace(/^https?:\/\/(www\.)?/, "")}`;
}

function safeFileName(s: string): string {
  return s.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/\s+/g, "_").slice(0, 120);
}

/** Name for the item's .txt download (and its title in ALL_PROMPTS.txt). */
function itemBaseName(item: QueueItem): string {
  if (item.info) return safeFileName(`${item.info.account ?? item.info.platform}_${item.info.id ?? item.id.slice(0, 8)}`);
  return baseName(item.name);
}

function decodeReelInfo(header: string | null): ReelInfo | undefined {
  if (!header) return undefined;
  try {
    const bytes = Uint8Array.from(atob(header), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as ReelInfo;
  } catch {
    return undefined;
  }
}

/** Downloads a TikTok / Instagram reel through the app's local /api/reel route (yt-dlp). */
async function fetchReel(url: string, signal: AbortSignal): Promise<{ file: File; info?: ReelInfo }> {
  const res = await fetch("/api/reel", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
    signal,
  });
  if (!res.ok) {
    let msg = "";
    try {
      msg = (await res.json()).error ?? "";
    } catch {
      // not JSON
    }
    if (res.status === 404 || res.status === 405) {
      msg = "Links only work when the app runs on your computer (pnpm dev). This copy of the app can't download reels.";
    }
    throw new Error(msg || `Download failed (HTTP ${res.status}).`);
  }
  const info = decodeReelInfo(res.headers.get("x-reel-info"));
  const blob = await res.blob();
  const name = `${safeFileName(`${info?.account ?? detectPlatform(url)}_${info?.id ?? idFromUrl(url) ?? "reel"}`)}.mp4`;
  return { file: new File([blob], name, { type: "video/mp4" }), info };
}

// ---------- component ----------

export function VideoToPromptApp() {
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [hydrated, setHydrated] = useState(false);

  // itemsRef is the source of truth so the runner always sees the latest queue;
  // `items` mirrors it to trigger renders.
  const itemsRef = useRef<QueueItem[]>([]);
  const [items, setItems] = useState<QueueItem[]>([]);
  const [running, setRunning] = useState(false);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [copiedAll, setCopiedAll] = useState(false);
  const [inputMode, setInputMode] = useState<"files" | "links">("files");
  const [linkText, setLinkText] = useState("");
  const abortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  const inputRef = useRef<HTMLInputElement>(null);

  const mutate = useCallback((fn: (prev: QueueItem[]) => QueueItem[]) => {
    itemsRef.current = fn(itemsRef.current);
    setItems(itemsRef.current);
  }, []);
  const patch = useCallback(
    (id: string, p: Partial<QueueItem> | ((it: QueueItem) => QueueItem)) =>
      mutate((prev) => prev.map((it) => (it.id === id ? (typeof p === "function" ? p(it) : { ...it, ...p }) : it))),
    [mutate],
  );

  useEffect(() => {
    setApiKey(loadApiKey());
    setModel(loadModel());
    setHydrated(true);
  }, []);

  // Live clock for elapsed times and retry countdowns.
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => setNow(Date.now()), 250);
    return () => clearInterval(t);
  }, [running]);

  // Warn before closing the tab mid-run; release preview URLs on unmount.
  useEffect(() => {
    if (!running) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [running]);
  useEffect(
    () => () => itemsRef.current.forEach((it) => it.previewUrl && URL.revokeObjectURL(it.previewUrl)),
    [],
  );

  // ----- adding / removing -----

  const addFiles = useCallback(
    (files: FileList | File[] | null) => {
      if (!files) return;
      const existing = new Set(
        itemsRef.current.filter((it) => it.file && !it.link).map((it) => `${it.file!.name}|${it.file!.size}|${it.file!.lastModified}`),
      );
      const added: QueueItem[] = [];
      const skipped: string[] = [];
      for (const f of Array.from(files)) {
        const key = `${f.name}|${f.size}|${f.lastModified}`;
        if (existing.has(key)) continue;
        if (!isVideoFile(f)) {
          skipped.push(`${f.name} (not a video)`);
          continue;
        }
        if (f.size > MAX_BYTES) {
          skipped.push(`${f.name} (${formatBytes(f.size)} — over 2 GB)`);
          continue;
        }
        existing.add(key);
        added.push({
          id: crypto.randomUUID(),
          name: f.name,
          file: f,
          previewUrl: URL.createObjectURL(f),
          path: uploadPathFor(f),
          status: "queued",
          stepStarts: {},
          stepEnds: {},
          attempt: 1,
        });
      }
      added.sort((a, b) => a.name.localeCompare(b.name));
      if (added.length) mutate((prev) => [...prev, ...added]);
      setNotice(skipped.length ? `Skipped ${skipped.length}: ${skipped.join(", ")}` : null);
      if (inputRef.current) inputRef.current.value = "";
    },
    [mutate],
  );

  const addLinks = useCallback(
    (text: string) => {
      const { links, skipped } = extractLinks(text);
      const existing = new Set(itemsRef.current.map((it) => it.link).filter(Boolean));
      const fresh = links.filter((l) => !existing.has(l));
      const added: QueueItem[] = fresh.map((link) => ({
        id: crypto.randomUUID(),
        name: linkLabel(link),
        link,
        path: "inline",
        status: "queued",
        stepStarts: {},
        stepEnds: {},
        attempt: 1,
      }));
      if (added.length) mutate((prev) => [...prev, ...added]);
      const notes: string[] = [];
      if (skipped.length) {
        const one = skipped.length === 1;
        notes.push(`Skipped ${skipped.length} link${one ? " that isn't" : "s that aren't"} TikTok or Instagram: ${skipped.join(", ")}`);
      }
      if (links.length - fresh.length) notes.push(`${links.length - fresh.length} already in the list.`);
      if (!links.length && !skipped.length) notes.push("No links found — paste TikTok or Instagram links, one per line.");
      setNotice(notes.length ? notes.join(" ") : null);
      if (added.length) setLinkText("");
    },
    [mutate],
  );

  const removeItem = useCallback(
    (id: string) => {
      const it = itemsRef.current.find((x) => x.id === id);
      if (!it || it.status === "running") return;
      if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      mutate((prev) => prev.filter((x) => x.id !== id));
    },
    [mutate],
  );

  const clearAll = useCallback(() => {
    if (runningRef.current) return;
    itemsRef.current.forEach((it) => it.previewUrl && URL.revokeObjectURL(it.previewUrl));
    mutate(() => []);
    setNotice(null);
    setRunStartedAt(null);
  }, [mutate]);

  // ----- runner: processes queued items one by one, picking up items queued mid-run -----

  const startRunner = useCallback(async () => {
    if (runningRef.current) return;
    if (!apiKey) {
      setSettingsOpen(true);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    runningRef.current = true;
    setRunning(true);
    setNotice(null);
    setRunStartedAt(Date.now());
    setNow(Date.now());
    try {
      let first = true;
      while (!controller.signal.aborted) {
        const next = itemsRef.current.find((it) => it.status === "queued");
        if (!next) break;
        if (!first) {
          await new Promise((r) => setTimeout(r, PAUSE_BETWEEN_MS));
          if (controller.signal.aborted) break;
        }
        first = false;
        const id = next.id;
        patch(id, { ...freshRunState(), status: "running", startedAt: Date.now() });
        try {
          let file = next.file;
          if (next.link) {
            if (!file) {
              patch(id, (it) => applyEvent(it, { type: "step", step: "fetching" }, Date.now()));
              const reel = await fetchReel(next.link, controller.signal);
              file = reel.file;
              const previewUrl = URL.createObjectURL(file);
              patch(id, {
                file,
                previewUrl,
                info: reel.info,
                name: reel.info?.account ? `@${reel.info.account} · ${linkLabel(next.link)}` : next.name,
                path: uploadPathFor(file),
              });
            } else {
              // Already downloaded on an earlier run (regenerate / retry): no need to fetch again.
              const t = Date.now();
              patch(id, (it) => ({ ...it, stepStarts: { ...it.stepStarts, fetching: t }, stepEnds: { ...it.stepEnds, fetching: t } }));
            }
          }
          if (!file) throw new Error("No video to process.");
          const text = await generatePromptFromVideo({
            file,
            apiKey,
            model,
            signal: controller.signal,
            onProgress: (ev) => patch(id, (it) => applyEvent(it, ev, Date.now())),
          });
          patch(id, { status: "done", prompt: text, finishedAt: Date.now(), retry: undefined });
        } catch (e) {
          // Daily quota used up: every remaining video would fail the same way on this
          // model, so pause the whole queue (this video included) instead of burning through it.
          if (isDailyQuotaError(e)) {
            patch(id, { status: "stopped", finishedAt: Date.now(), retry: undefined });
            mutate((prev) => prev.map((it) => (it.status === "queued" ? { ...it, status: "stopped" } : it)));
            const waiting = itemsRef.current.filter((it) => it.status === "stopped").length;
            setNotice(
              `${e.message} Paused with ${waiting} video${waiting === 1 ? "" : "s"} still to do — change the model in Settings, then press Generate.`,
            );
            break;
          }
          const stopped = controller.signal.aborted || isAbortError(e);
          patch(id, {
            status: stopped ? "stopped" : "failed",
            error: stopped ? undefined : e instanceof Error ? e.message : String(e),
            finishedAt: Date.now(),
            retry: undefined,
          });
        }
      }
    } finally {
      runningRef.current = false;
      abortRef.current = null;
      setRunning(false);
      setNow(Date.now());
    }
  }, [apiKey, model, patch, mutate]);

  const queueAndRun = useCallback(
    (pred: (it: QueueItem) => boolean) => {
      mutate((prev) => prev.map((it) => (pred(it) ? { ...it, ...freshRunState(), status: "queued" } : it)));
      void startRunner();
    },
    [mutate, startRunner],
  );

  const stop = useCallback(() => abortRef.current?.abort(), []);

  // ----- derived stats -----

  const stats = useMemo(() => {
    const count = (s: ItemStatus) => items.filter((it) => it.status === s).length;
    const done = items.filter((it) => it.status === "done");
    const durations = done
      .filter((it) => it.startedAt && it.finishedAt)
      .map((it) => it.finishedAt! - it.startedAt!);
    const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
    const current = items.find((it) => it.status === "running");
    const queued = count("queued");
    let eta: number | null = null;
    if (avg !== null && running) {
      const currentLeft = current?.startedAt ? Math.max(0, avg - (now - current.startedAt)) : 0;
      eta = currentLeft + queued * (avg + PAUSE_BETWEEN_MS);
    }
    return {
      total: items.length,
      done: done.length,
      failed: count("failed"),
      queued,
      stopped: count("stopped"),
      current,
      avg,
      eta,
    };
  }, [items, now, running]);

  const doneItems = useMemo(() => items.filter((it) => it.status === "done" && it.prompt), [items]);
  const allText = useMemo(
    () => formatAllPrompts(doneItems.map((it) => ({ title: itemBaseName(it), prompt: it.prompt!, info: it.info }))),
    [doneItems],
  );
  const csvText = useMemo(() => {
    const rows = doneItems.filter((it) => it.info).map((it) => ({ info: it.info!, promptFile: `${itemBaseName(it)}.txt` }));
    return rows.length ? formatReelsCsv(rows) : "";
  }, [doneItems]);
  const linksInText = useMemo(() => extractLinks(linkText).links.length, [linkText]);

  const handleCopyAll = useCallback(async () => {
    if (!allText) return;
    await navigator.clipboard.writeText(allText);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1500);
  }, [allText]);

  const modelLabel = SUPPORTED_MODELS.find((m) => m.id === model)?.label.split(" — ")[0] ?? model;
  const single = items.length === 1;
  const pendingCount = stats.queued + stats.stopped;

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="mx-auto flex w-full max-w-4xl items-center justify-between px-6 pt-6">
        <div className="flex items-center gap-2">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-[#6366f1] to-[#8b5cf6] text-white">
            <span className="text-sm font-bold">V2P</span>
          </div>
          <span className="font-medium">Video to Prompt</span>
        </div>
        <div className="flex items-center gap-1">
          <a
            href={GITHUB_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="rounded-lg p-2 text-[var(--muted-foreground)] transition hover:bg-white/5 hover:text-[var(--foreground)]"
            aria-label="GitHub"
          >
            <GithubIcon size={18} />
          </a>
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="rounded-lg p-2 text-[var(--muted-foreground)] transition hover:bg-white/5 hover:text-[var(--foreground)]"
            aria-label="Settings"
          >
            <Settings size={18} />
          </button>
        </div>
      </header>

      <main
        className={`mx-auto flex w-full max-w-4xl flex-1 flex-col items-center px-4 sm:px-6 ${
          items.length ? "py-8" : "py-12 sm:py-20"
        }`}
      >
        <div className="text-center">
          <h1 className={`font-semibold tracking-tight ${items.length ? "text-3xl" : "text-4xl sm:text-5xl"}`}>
            Video to Prompt
          </h1>
          {!items.length && (
            <p className="mx-auto mt-4 max-w-xl text-base text-[var(--muted-foreground)] sm:text-lg">
              Drop videos or paste TikTok / Instagram links — one or a whole batch — and get ready-to-use prompts
              for Veo, Sora, Seedance, and any AI video generator. Powered by Gemini, free, open source.
            </p>
          )}
        </div>

        <div className={`w-full max-w-3xl ${items.length ? "mt-6" : "mt-12"}`}>
          {/* input mode tabs */}
          <div className="mb-3 flex gap-1 rounded-xl border border-[var(--border)] bg-[var(--muted)]/40 p-1 text-sm" role="tablist">
            {(
              [
                ["files", "Upload videos", Upload],
                ["links", "Paste TikTok / Instagram links", Link2],
              ] as const
            ).map(([mode, label, Icon]) => (
              <button
                key={mode}
                type="button"
                role="tab"
                aria-selected={inputMode === mode}
                onClick={() => setInputMode(mode)}
                className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
                  inputMode === mode
                    ? "bg-[var(--accent)] text-white"
                    : "text-[var(--muted-foreground)] hover:bg-white/5 hover:text-[var(--foreground)]"
                }`}
              >
                <Icon size={14} /> {label}
              </button>
            ))}
          </div>

          {inputMode === "links" ? (
            <div className="rounded-2xl border border-[var(--border)] bg-[var(--muted)]/40 p-3">
              <textarea
                value={linkText}
                onChange={(e) => setLinkText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) addLinks(linkText);
                }}
                rows={items.length ? 3 : 6}
                placeholder={"Paste links, one per line:\nhttps://www.tiktok.com/@user/video/7300000000000000000\nhttps://www.instagram.com/reel/AbCdEfGhIjK/"}
                className="w-full resize-y rounded-lg border border-[var(--border)] bg-black/30 px-3 py-2 font-mono text-xs leading-relaxed outline-none placeholder:text-[var(--muted-foreground)]/60 focus:border-[var(--accent)]/60"
                aria-label="TikTok or Instagram links"
              />
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => addLinks(linkText)}
                  disabled={!linkText.trim()}
                  className={`${btn} bg-[var(--accent)] text-white hover:opacity-90`}
                >
                  <Link2 size={14} /> {linksInText > 1 ? `Add ${linksInText} links` : "Add links"}
                </button>
                <p className="text-xs text-[var(--muted-foreground)]">
                  Reels are downloaded on your computer with yt-dlp (free) with their views, likes, comments, shares and
                  caption. Instagram hides views, shares and followers from logged-out visitors.
                </p>
              </div>
            </div>
          ) : (
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              addFiles(e.dataTransfer.files);
            }}
            className={`flex w-full items-center justify-center rounded-2xl border-2 border-dashed border-[var(--border)] bg-[var(--muted)]/40 text-center transition hover:border-[var(--accent)]/60 hover:bg-[var(--muted)]/70 ${
              items.length ? "gap-3 px-4 py-4" : "flex-col p-12"
            }`}
          >
            <Upload size={items.length ? 18 : 32} className="text-[var(--muted-foreground)]" />
            <div className={items.length ? "text-left" : ""}>
              <p className={`font-medium ${items.length ? "text-sm" : "mt-4 text-base"}`}>
                {items.length ? "Add more videos" : "Drop videos here, or click to choose"}
              </p>
              <p className="mt-1 text-xs text-[var(--muted-foreground)] sm:text-sm">
                One or many at once · MP4, MOV, WebM and others · up to 2 GB each
              </p>
            </div>
          </button>
          )}
          <input
            ref={inputRef}
            type="file"
            multiple
            accept="video/*,.mkv,.avi,.wmv,.3gp,.flv"
            className="hidden"
            onChange={(e) => addFiles(e.target.files)}
          />

          {notice && (
            <div className="mt-3 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="flex-1">{notice}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">
                <X size={14} />
              </button>
            </div>
          )}

          {hydrated && !apiKey && (
            <div className="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm">
              <span className="text-amber-200">You&apos;ll need a free Gemini API key to generate prompts. </span>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="font-medium text-amber-100 underline-offset-2 hover:underline"
              >
                Add it in Settings
              </button>
            </div>
          )}

          {items.length > 0 && (
            <SummaryPanel
              stats={stats}
              running={running}
              runElapsed={runStartedAt ? now - runStartedAt : 0}
              modelLabel={modelLabel}
              pendingCount={pendingCount}
              hasResults={!!allText}
              copiedAll={copiedAll}
              now={now}
              onStart={() => queueAndRun((it) => it.status === "stopped")}
              onStop={stop}
              onRetryFailed={() => queueAndRun((it) => it.status === "failed")}
              onDownloadAll={() => downloadText("ALL_PROMPTS.txt", allText)}
              onDownloadCsv={csvText ? () => downloadText("reels.csv", csvText, "text/csv;charset=utf-8") : undefined}
              onCopyAll={handleCopyAll}
              onClear={clearAll}
            />
          )}

          <div className="mt-4 space-y-3">
            {items.map((it, i) => (
              <ItemCard
                key={it.id}
                item={it}
                index={i}
                total={items.length}
                now={now}
                single={single}
                busy={running}
                onRemove={() => removeItem(it.id)}
                onRun={() => queueAndRun((x) => x.id === it.id)}
              />
            ))}
          </div>
        </div>
      </main>

      <footer className="mx-auto flex w-full max-w-4xl flex-col items-center justify-between gap-2 px-6 py-8 text-xs text-[var(--muted-foreground)] sm:flex-row">
        <p>Open source · MIT</p>
        <div className="flex items-center gap-4">
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="hover:text-[var(--foreground)]">
            GitHub
          </a>
          <span>Powered by Google Gemini</span>
        </div>
      </footer>

      <ApiKeyDialog
        open={settingsOpen}
        initialApiKey={apiKey}
        initialModel={model}
        onClose={() => setSettingsOpen(false)}
        onSave={(k, m) => {
          saveApiKey(k);
          saveModel(m);
          setApiKey(k);
          setModel(m);
          setSettingsOpen(false);
        }}
      />
    </div>
  );
}

// ---------- overall progress ----------

const btn =
  "inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50";
const btnGhost = `${btn} border border-[var(--border)] text-[var(--muted-foreground)] hover:bg-white/5 hover:text-[var(--foreground)]`;

function SummaryPanel(props: {
  stats: {
    total: number;
    done: number;
    failed: number;
    queued: number;
    stopped: number;
    current?: QueueItem;
    avg: number | null;
    eta: number | null;
  };
  running: boolean;
  runElapsed: number;
  modelLabel: string;
  pendingCount: number;
  hasResults: boolean;
  copiedAll: boolean;
  now: number;
  onStart: () => void;
  onStop: () => void;
  onRetryFailed: () => void;
  onDownloadAll: () => void;
  onDownloadCsv?: () => void;
  onCopyAll: () => void;
  onClear: () => void;
}) {
  const { stats, running, now } = props;
  const pct = stats.total ? Math.round((stats.done / stats.total) * 100) : 0;
  const seg = (n: number) => `${stats.total ? (n / stats.total) * 100 : 0}%`;
  const cur = stats.current;

  return (
    <div className="mt-4 rounded-2xl border border-[var(--border)] bg-[var(--muted)]/60 p-4 sm:p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-semibold">
          {stats.total === 1 ? "1 video" : `${stats.total} videos`}
          <span className="ml-2 text-sm font-normal text-[var(--muted-foreground)]">
            {stats.done} of {stats.total} done · {pct}%
            {stats.failed > 0 && <span className="text-red-300"> · {stats.failed} failed</span>}
          </span>
        </h2>
        <span className="text-xs text-[var(--muted-foreground)]">Model: {props.modelLabel}</span>
      </div>

      {/* overall bar: done | failed | running */}
      <div
        className="mt-3 flex h-2.5 w-full overflow-hidden rounded-full bg-black/40"
        role="progressbar"
        aria-valuenow={pct}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div className="h-full bg-[var(--success)] transition-all" style={{ width: seg(stats.done) }} />
        <div className="h-full bg-[var(--danger)] transition-all" style={{ width: seg(stats.failed) }} />
        {cur && <div className="h-full animate-pulse bg-[var(--accent)]" style={{ width: seg(1) }} />}
      </div>

      <dl className="mt-3 grid grid-cols-3 gap-2 text-center sm:grid-cols-6">
        <Stat label="Done" value={stats.done} tone="text-[var(--success)]" />
        <Stat label="Failed" value={stats.failed} tone={stats.failed ? "text-[var(--danger)]" : undefined} />
        <Stat label="Waiting" value={stats.queued + stats.stopped} />
        <Stat label="Elapsed" value={props.runElapsed ? formatDuration(props.runElapsed) : "—"} />
        <Stat label="Avg / video" value={stats.avg !== null ? formatDuration(stats.avg) : "—"} />
        <Stat label="Time left" value={stats.eta !== null ? `~${formatDuration(stats.eta)}` : "—"} />
      </dl>

      {cur && (
        <div className="mt-3 flex items-center gap-2 rounded-lg bg-black/40 px-3 py-2 text-sm">
          <Loader2 size={14} className="shrink-0 animate-spin text-[var(--accent)]" />
          <span className="min-w-0 truncate">
            <span className="text-[var(--muted-foreground)]">Now: </span>
            {cur.name}
            <span className="text-[var(--muted-foreground)]">
              {" "}
              — {cur.retry ? "waiting to retry" : cur.step ? STEP_LABEL[cur.step].toLowerCase() : "starting"} ·{" "}
              {cur.startedAt ? formatDuration(now - cur.startedAt) : ""}
            </span>
          </span>
        </div>
      )}

      <div className="mt-4 flex flex-wrap gap-2">
        {running ? (
          <button type="button" onClick={props.onStop} className={`${btn} bg-[var(--danger)]/90 text-white hover:opacity-90`}>
            <Square size={14} /> Stop
          </button>
        ) : props.pendingCount === 0 ? null : (
          <button
            type="button"
            onClick={props.onStart}
            className={`${btn} bg-[var(--accent)] text-white hover:opacity-90`}
          >
            <Play size={14} />
            {stats.total === 1
              ? "Generate prompt"
              : props.pendingCount === stats.total
                ? `Generate all ${stats.total}`
                : `Generate ${props.pendingCount} remaining`}
          </button>
        )}
        {stats.failed > 0 && (
          <button type="button" onClick={props.onRetryFailed} disabled={running} className={btnGhost}>
            <RotateCcw size={14} /> Retry {stats.failed} failed
          </button>
        )}
        <button type="button" onClick={props.onDownloadAll} disabled={!props.hasResults} className={btnGhost}>
          <Download size={14} /> Download all (.txt)
        </button>
        {props.onDownloadCsv && (
          <button type="button" onClick={props.onDownloadCsv} className={btnGhost}>
            <Download size={14} /> Reel stats (.csv)
          </button>
        )}
        <button type="button" onClick={props.onCopyAll} disabled={!props.hasResults} className={btnGhost}>
          {props.copiedAll ? <Check size={14} className="text-[var(--success)]" /> : <Copy size={14} />}
          {props.copiedAll ? "Copied" : "Copy all"}
        </button>
        <button type="button" onClick={props.onClear} disabled={running} className={`${btnGhost} sm:ml-auto`}>
          <Trash2 size={14} /> Clear
        </button>
      </div>
    </div>
  );
}

function Stat({ label, value, tone }: { label: string; value: string | number; tone?: string }) {
  return (
    <div className="rounded-lg bg-black/30 px-2 py-1.5">
      <dt className="text-[10px] uppercase tracking-wide text-[var(--muted-foreground)]">{label}</dt>
      <dd className={`text-sm font-semibold tabular-nums ${tone ?? ""}`}>{value}</dd>
    </div>
  );
}

// ---------- per-video card ----------

const STATUS_BADGE: Record<ItemStatus, { label: string; cls: string }> = {
  queued: { label: "Queued", cls: "bg-white/5 text-[var(--muted-foreground)]" },
  running: { label: "Working", cls: "bg-[var(--accent)]/20 text-indigo-200" },
  done: { label: "Done", cls: "bg-[var(--success)]/15 text-green-300" },
  failed: { label: "Failed", cls: "bg-[var(--danger)]/15 text-red-300" },
  stopped: { label: "Stopped", cls: "bg-amber-500/15 text-amber-200" },
};

function ItemCard(props: {
  item: QueueItem;
  index: number;
  total: number;
  now: number;
  single: boolean;
  busy: boolean;
  onRemove: () => void;
  onRun: () => void;
}) {
  const { item, now, single } = props;
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const expanded = single || open;
  const steps = stepsFor(item);
  const badge = STATUS_BADGE[item.status];
  const elapsed = item.startedAt ? (item.finishedAt ?? now) - item.startedAt : null;
  const showSteps = item.status !== "queued" || single;

  const copy = async () => {
    if (!item.prompt) return;
    await navigator.clipboard.writeText(item.prompt);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div
      className={`rounded-2xl border bg-[var(--muted)]/60 p-3 sm:p-4 ${
        item.status === "running" ? "border-[var(--accent)]/50" : "border-[var(--border)]"
      }`}
    >
      <div className="flex items-start gap-3">
        {item.previewUrl ? (
          <video
            src={`${item.previewUrl}#t=0.1`}
            className={`shrink-0 rounded-lg bg-black object-cover ${single ? "aspect-[9/16] w-28 sm:w-32" : "aspect-[9/16] w-12"}`}
            muted
            playsInline
            preload="metadata"
            controls={single}
          />
        ) : (
          <div
            className={`flex shrink-0 items-center justify-center rounded-lg bg-black/50 text-[10px] font-semibold text-[var(--muted-foreground)] ${
              single ? "aspect-[9/16] w-28 sm:w-32" : "aspect-[9/16] w-12"
            }`}
          >
            {item.link ? (detectPlatform(item.link) === "tiktok" ? "TikTok" : "IG") : ""}
          </div>
        )}
        <div className="min-w-0 flex-1">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium" title={item.link ?? item.name}>
                {props.total > 1 && <span className="mr-1.5 text-[var(--muted-foreground)]">{props.index + 1}.</span>}
                {item.name}
              </p>
              <p className="mt-0.5 flex flex-wrap items-center gap-x-1 text-xs text-[var(--muted-foreground)]">
                {item.link && (
                  <a
                    href={item.link}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-0.5 underline-offset-2 hover:text-[var(--foreground)] hover:underline"
                  >
                    open original <ExternalLink size={10} />
                  </a>
                )}
                {item.link && item.file && <span>·</span>}
                {item.file && (
                  <span>
                    {formatBytes(item.file.size)} · {item.path === "inline" ? "sent directly" : "via Gemini Files API"}
                  </span>
                )}
                {elapsed !== null && <span>· {formatDuration(elapsed)}</span>}
                {item.status === "running" && item.attempt > 1 && <span>· attempt {item.attempt}</span>}
              </p>
            </div>
            <span className={`shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${badge.cls}`}>
              {item.status === "running" && <Loader2 size={10} className="mr-1 inline animate-spin" />}
              {badge.label}
            </span>
          </div>

          {item.info && <ReelDetails info={item.info} />}

          {showSteps && <StepTracker item={item} steps={steps} now={now} />}

          {item.retry && <RetryNotice retry={item.retry} now={now} />}

          {item.status === "failed" && item.error && (
            <p className="mt-2 rounded-lg border border-[var(--danger)]/40 bg-[var(--danger)]/10 px-3 py-2 text-xs text-red-200">
              {item.error}
            </p>
          )}

          <div className="mt-2 flex flex-wrap gap-1.5">
            {item.status === "done" && !single && (
              <button type="button" onClick={() => setOpen((o) => !o)} className={`${btnGhost} px-2 py-1 text-xs`}>
                <ChevronDown size={12} className={`transition ${open ? "rotate-180" : ""}`} />
                {open ? "Hide prompt" : "Show prompt"}
              </button>
            )}
            {item.status === "done" && (
              <>
                <button type="button" onClick={copy} className={`${btnGhost} px-2 py-1 text-xs`}>
                  {copied ? <Check size={12} className="text-[var(--success)]" /> : <Copy size={12} />}
                  {copied ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  onClick={() => downloadText(`${itemBaseName(item)}.txt`, formatPromptFile(item.prompt ?? "", item.info))}
                  className={`${btnGhost} px-2 py-1 text-xs`}
                >
                  <Download size={12} /> .txt
                </button>
              </>
            )}
            {(item.status === "done" || item.status === "failed" || item.status === "stopped") && (
              <button type="button" onClick={props.onRun} disabled={props.busy} className={`${btnGhost} px-2 py-1 text-xs`}>
                <RefreshCw size={12} /> {item.status === "done" ? "Regenerate" : "Retry"}
              </button>
            )}
            {item.status !== "running" && (
              <button type="button" onClick={props.onRemove} className={`${btnGhost} px-2 py-1 text-xs`}>
                <X size={12} /> Remove
              </button>
            )}
          </div>
        </div>
      </div>

      {item.status === "done" && item.prompt && expanded && (
        <div className="mt-3 rounded-xl border border-[var(--border)] bg-black/30 p-4">
          <p className="whitespace-pre-wrap text-sm leading-relaxed">{item.prompt}</p>
          <a
            href={seegenLink(item.prompt)}
            target="_blank"
            rel="noopener noreferrer"
            className="mt-4 inline-flex items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-[#6366f1] to-[#8b5cf6] px-3 py-2 text-xs font-semibold text-white transition hover:opacity-95"
          >
            Generate this video on Seegen.ai →
          </a>
        </div>
      )}
    </div>
  );
}

function ReelDetails({ info }: { info: ReelInfo }) {
  const [showCaption, setShowCaption] = useState(false);
  const fmt = (n?: number) => (typeof n === "number" ? n.toLocaleString("en-US") : null);
  const stats: [typeof Eye, string, string | null][] = [
    [Users, "followers", fmt(info.followers)],
    [Eye, "views", fmt(info.views)],
    [Heart, "likes", fmt(info.likes)],
    [MessageCircle, "comments", fmt(info.comments)],
    [Share2, "shares", fmt(info.shares)],
    [Bookmark, "saves", fmt(info.saves)],
    [Calendar, "posted", info.uploadDate ?? null],
    [Clock, "duration", typeof info.duration === "number" ? `${Math.round(info.duration)}s` : null],
  ];
  const shown = stats.filter(([, , v]) => v !== null);
  const missing = stats.filter(([, label, v]) => v === null && ["followers", "views", "shares"].includes(label)).map(([, l]) => l);
  return (
    <div className="mt-2 rounded-lg bg-black/30 px-3 py-2 text-xs">
      <div className="flex flex-wrap gap-x-3 gap-y-1">
        {info.account && (
          <span className="font-medium">
            @{info.account}
            {info.accountName && info.accountName !== info.account && (
              <span className="font-normal text-[var(--muted-foreground)]"> ({info.accountName})</span>
            )}
          </span>
        )}
        {shown.map(([Icon, label, v]) => (
          <span key={label} className="inline-flex items-center gap-1 tabular-nums" title={label}>
            <Icon size={11} className="text-[var(--muted-foreground)]" />
            {v}
            <span className="text-[var(--muted-foreground)]">{label}</span>
          </span>
        ))}
      </div>
      {missing.length > 0 && (
        <p className="mt-1 text-[11px] text-[var(--muted-foreground)]/80">
          {missing.join(", ")} not public without login
        </p>
      )}
      {info.description && (
        <div className="mt-1.5">
          <button
            type="button"
            onClick={() => setShowCaption((s) => !s)}
            className="inline-flex items-center gap-1 text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
          >
            <ChevronDown size={11} className={`transition ${showCaption ? "rotate-180" : ""}`} />
            {showCaption ? "Hide description" : "Description"}
          </button>
          <p className={`mt-1 whitespace-pre-wrap text-[var(--foreground)]/90 ${showCaption ? "" : "line-clamp-1"}`}>
            {info.description}
          </p>
        </div>
      )}
    </div>
  );
}

function StepTracker({ item, steps, now }: { item: QueueItem; steps: UiStep[]; now: number }) {
  const activeIdx = item.step ? steps.indexOf(item.step) : -1;
  const allDone = item.status === "done";

  const stateOf = (s: UiStep, i: number): "done" | "active" | "failed" | "pending" => {
    if (allDone || item.stepEnds[s]) return "done";
    if (i === activeIdx) return item.status === "running" ? "active" : item.status === "failed" ? "failed" : "pending";
    return "pending";
  };

  const detail = (): string | null => {
    if (item.status !== "running" || !item.step) return item.status === "running" ? "Starting…" : null;
    const since = item.stepStarts[item.step] ? formatDuration(now - item.stepStarts[item.step]!) : "";
    switch (item.step) {
      case "fetching":
        return `Downloading the reel and its stats from ${
          item.link && detectPlatform(item.link) === "tiktok" ? "TikTok" : "Instagram"
        } (yt-dlp)… ${since}`;
      case "reading":
        return `Reading the video from your disk… ${item.readPercent ?? 0}%`;
      case "uploading":
        return `Uploading to Gemini Files API… ${since}`;
      case "processing":
        return `Gemini is preparing the video${item.checks ? ` (status check ${item.checks})` : ""}… ${since}`;
      case "generating":
        return item.retry
          ? null
          : `Gemini is watching the video and writing the prompt… ${since}`;
    }
  };

  const d = detail();

  return (
    <div className="mt-3">
      {/* segmented bar, one segment per step */}
      <div className="flex gap-1">
        {steps.map((s, i) => {
          const st = stateOf(s, i);
          const fill =
            st === "done"
              ? "100%"
              : st === "active" && s === "reading"
                ? `${item.readPercent ?? 0}%`
                : st === "active"
                  ? "100%"
                  : "0%";
          return (
            <div key={s} className="h-1.5 flex-1 overflow-hidden rounded-full bg-black/40">
              <div
                className={`h-full transition-all ${
                  st === "done"
                    ? "bg-[var(--success)]"
                    : st === "failed"
                      ? "bg-[var(--danger)]"
                      : st === "active"
                        ? `bg-[var(--accent)] ${s === "reading" ? "" : "animate-pulse"}`
                        : ""
                }`}
                style={{ width: st === "failed" ? "100%" : fill }}
              />
            </div>
          );
        })}
      </div>
      <ol className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs">
        {steps.map((s, i) => {
          const st = stateOf(s, i);
          const start = item.stepStarts[s];
          const end = item.stepEnds[s];
          const stepEnd = end ?? (st === "active" ? now : st === "failed" ? (item.finishedAt ?? start) : start);
          const dur = start !== undefined && stepEnd !== undefined ? formatDuration(stepEnd - start) : null;
          return (
            <li
              key={s}
              className={`flex items-center gap-1 ${
                st === "pending" ? "text-[var(--muted-foreground)]/60" : st === "failed" ? "text-red-300" : ""
              }`}
            >
              {st === "done" ? (
                <Check size={12} className="text-[var(--success)]" />
              ) : st === "active" ? (
                <Loader2 size={12} className="animate-spin text-[var(--accent)]" />
              ) : st === "failed" ? (
                <X size={12} />
              ) : (
                <Circle size={10} />
              )}
              <span>{STEP_LABEL[s]}</span>
              {dur && st !== "pending" && <span className="tabular-nums text-[var(--muted-foreground)]">{dur}</span>}
            </li>
          );
        })}
      </ol>
      {d && <p className="mt-1.5 text-xs text-[var(--muted-foreground)]">{d}</p>}
    </div>
  );
}

function RetryNotice({ retry, now }: { retry: RetryInfo; now: number }) {
  const left = Math.max(0, Math.ceil((retry.retryAt - now) / 1000));
  return (
    <p className="mt-2 flex items-center gap-1.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-200">
      <AlertTriangle size={12} className="shrink-0" />
      Gemini is busy ({retry.status} {RETRY_REASON[retry.status] ?? "error"}) — attempt {retry.attempt} of{" "}
      {retry.maxAttempts} {left > 0 ? `in ${left}s` : "now…"}
    </p>
  );
}
