"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AlertTriangle,
  Bookmark,
  Calendar,
  CalendarClock,
  Check,
  ChevronDown,
  Circle,
  ClipboardPaste,
  HardDriveDownload,
  MousePointerClick,
  Music,
  Search,
  Clock,
  Copy,
  Download,
  ExternalLink,
  Eye,
  Heart,
  LayoutGrid,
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
  ModelKeyPool,
  isAllLimitsError,
  modelChain,
  uploadPathFor,
  type ProgressEvent,
  type Step,
  type UploadPath,
} from "../lib/gemini";
import {
  DEFAULT_MODEL,
  SUPPORTED_MODELS,
  loadApiKeys,
  loadAutoSwitch,
  loadModel,
  saveApiKeys,
  saveAutoSwitch,
  saveModel,
} from "../lib/storage";
import {
  detectPlatform,
  extractLinks,
  formatAllPrompts,
  formatAudioBlock,
  formatOnScreenText,
  formatPromptFile,
  formatReelsCsv,
  formatScenes,
  promptWithOnScreen,
  idFromUrl,
  accountFromInput,
  withAccountStats,
  withListedNumbers,
  type AudioAnalysis,
  type OnScreenSegment,
  type Shot,
  type ReelInfo,
} from "../lib/reel-format";
import { fetchAccountStats, fetchReel, listAccountReels, muteVideo, readAudio, readOnScreen, safeFileName } from "../lib/local-api";
import { deleteFiles, getValue, loadFile, requestPersistence, saveFile, setValue } from "../lib/persist";
import { historyStore, linkKey, noHistory, type HistoryEntry } from "../lib/history";
import { HistoryPanel } from "./HistoryPanel";
import { ApiKeyDialog } from "./ApiKeyDialog";
import { BrowserButtonDialog } from "./BrowserButtonDialog";

const SEEGEN_BASE = "https://seegen.ai/app";
const UTM_PARAMS = {
  utm_source: "imooooc",
  utm_medium: "referral",
  utm_campaign: "video-to-prompt",
} as const;
const GITHUB_URL = "https://github.com/imooooc/video-to-prompt";

const VIDEO_EXTENSIONS = [".mp4", ".mov", ".webm", ".avi", ".wmv", ".3gp", ".mkv", ".mpeg", ".mpg", ".flv"];
const MAX_BYTES = 1.9 * 1024 * 1024 * 1024; // 1.9GB — Gemini free tier hard limit is 2GB
// Per-minute limits are handled by waiting exactly as long as Gemini asks (app/lib/quota.ts),
// so only a short gap between videos is needed.
const PAUSE_BETWEEN_MS = 300;
/**
 * Videos processed at the same time. Each video spends most of its time on other things than its single Gemini
 * request (download, on-screen text, audio, account), so 3 at once keeps one free key under its per-minute limit;
 * each extra key (its own limits) adds one more, up to 6. The server caps the CPU-heavy steps and Instagram
 * requests on its side, so more videos at once never overload the computer or the account.
 */
const parallelFor = (keys: number) => Math.min(6, 2 + Math.max(1, keys));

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
type UiStep = Step | "fetching" | "profile";

const STEP_LABEL: Record<UiStep, string> = {
  fetching: "Download reel",
  profile: "Account stats",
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
  model?: string;
  reason?: string;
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
  /** Views / likes / comments from the account's reel list (added with a profile link); fresher than the reel page. */
  listed?: { views: number | null; likes: number | null; comments: number | null };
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
  /** Model that wrote the prompt. */
  model?: string;
  /** True when the model only saw the picture (Gemma: no dialogue/music). */
  videoOnly?: boolean;
  /** Latest automatic model/key switch, e.g. "gemini-4-hydrogen → gemini-3.8-flash: daily free limit reached". */
  switchNote?: string;
  /** Work that runs alongside Gemini: account stats (Instagram) and on-screen text (OCR). */
  side?: Partial<Record<SideTaskName, SideTask>>;
  /** Text shown on screen, read with local OCR: placement, size and (AI-described) font. */
  onScreen?: OnScreenSegment[];
  /** Camera shots between cuts (PySceneDetect). */
  shots?: Shot[];
  /** What can be heard: voice transcript, music (tempo, style), sound effects — local open-source analysis. */
  audio?: AudioAnalysis;
}

/** What is saved between sessions: everything except the File object and its preview URL. */
type SavedItem = Omit<QueueItem, "file" | "previewUrl"> & { hasFile: boolean };
interface SavedUi {
  inputMode?: "files" | "links";
  linkText?: string;
}
interface Toast {
  id: string;
  text: string;
  action?: { label: string; run: () => void };
}
type Filter = "all" | "running" | "waiting" | "done" | "failed";

type SideTaskName = "account" | "ocr" | "audio";
interface SideTask {
  state: "running" | "done" | "failed";
  startedAt: number;
  endedAt?: number;
  note?: string;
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
    model: undefined,
    videoOnly: undefined,
    switchNote: undefined,
    side: undefined, // on-screen text, cuts and audio are kept: same video, same results
  };
}

type UiEvent = ProgressEvent | { type: "step"; step: "fetching" | "profile"; percent?: undefined; checks?: undefined };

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
        retry: { status: ev.status, attempt: ev.attempt, maxAttempts: ev.maxAttempts, retryAt: ev.retryAt, model: ev.model, reason: ev.reason },
      };
    case "switch":
      return { ...item, retry: undefined, attempt: 1, switchNote: `${ev.from} → ${ev.to} (${ev.reason})` };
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
  if (!item.link) return STEPS_BY_PATH[item.path];
  return ["fetching", ...STEPS_BY_PATH[item.path]];
}

const PLATFORM_LABEL = { tiktok: "TikTok", instagram: "Instagram", other: "Link" } as const;

function linkLabel(url: string): string {
  return `${PLATFORM_LABEL[detectPlatform(url)]} · ${idFromUrl(url) ?? url.replace(/^https?:\/\/(www\.)?/, "")}`;
}

/** Name for the item's .txt download (and its title in ALL_PROMPTS.txt). */
function itemBaseName(item: QueueItem): string {
  if (item.info) return safeFileName(`${item.info.account ?? item.info.platform}_${item.info.id ?? item.id.slice(0, 8)}`);
  return baseName(item.name);
}

// ---------- component ----------

export function VideoToPromptApp() {
  const [apiKeys, setApiKeys] = useState<string[]>([]);
  const [model, setModel] = useState(DEFAULT_MODEL);
  const [autoSwitch, setAutoSwitch] = useState(true);
  // Remembers which model/key pairs hit a limit during this session, so later videos skip them.
  const poolRef = useRef<{ sig: string; pool: ModelKeyPool } | null>(null);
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
  const [inputMode, setInputMode] = useState<"files" | "links">("links");
  const [view, setView] = useState<"work" | "history">("work");
  const historyEntries = useSyncExternalStore(historyStore.subscribe, historyStore.getAll, noHistory);
  const [linkText, setLinkText] = useState("");
  /** True once the saved session has been loaded (saving starts only after that). */
  const [sessionLoaded, setSessionLoaded] = useState(false);
  const savedFilesRef = useRef(new Set<string>());
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [dragging, setDragging] = useState(false);
  const [filter, setFilter] = useState<Filter>("all");
  const [browserButtonOpen, setBrowserButtonOpen] = useState(false);
  const [search, setSearch] = useState("");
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
    setApiKeys(loadApiKeys());
    setModel(loadModel());
    setAutoSwitch(loadAutoSwitch());
    setHydrated(true);
  }, []);

  const toast = useCallback((text: string, action?: Toast["action"]) => {
    const id = crypto.randomUUID();
    setToasts((t) => [...t.slice(-3), { id, text, action }]);
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), action ? 7000 : 3500);
  }, []);

  // ----- saved session: restore on load, save on every change -----

  useEffect(() => {
    let cancelled = false;
    (async () => {
      void requestPersistence();
      const [saved, ui] = await Promise.all([getValue<SavedItem[]>("queue"), getValue<SavedUi>("ui")]);
      if (cancelled) return;
      if (ui) {
        setInputMode(ui.inputMode ?? "links");
        setLinkText(ui.linkText ?? "");
      }
      if (saved?.length) {
        const restored: QueueItem[] = [];
        for (const s of saved) {
          const file = s.hasFile ? await loadFile(s.id) : undefined;
          if (file) savedFilesRef.current.add(s.id);
          const { hasFile: _hasFile, ...rest } = s;
          void _hasFile;
          const interrupted = s.status === "running";
          const lostFile = !file && !s.link && s.status !== "done";
          restored.push({
            ...rest,
            file,
            previewUrl: file ? URL.createObjectURL(file) : undefined,
            retry: undefined,
            status: interrupted ? "stopped" : lostFile ? "failed" : s.status,
            error: lostFile ? "The video wasn't saved (browser storage full). Add it again to process it." : s.error,
          });
        }
        if (cancelled) return;
        // Keep anything added while loading (e.g. a link from the browser button).
        mutate((prev) => [...restored, ...prev.filter((p) => !restored.some((r) => r.id === p.id))]);
        const done = restored.filter((r) => r.status === "done").length;
        const unfinished = restored.filter((r) => r.status === "stopped" || r.status === "queued").length;
        toast(
          `Session restored: ${restored.length} video${restored.length === 1 ? "" : "s"}, ${done} done${
            unfinished ? `, ${unfinished} still to do` : ""
          }.`,
        );
      }
      setSessionLoaded(true);
    })();
    return () => {
      cancelled = true;
    };
  }, [mutate, toast]);

  useEffect(() => {
    if (!sessionLoaded) return;
    const t = setTimeout(() => {
      void setValue(
        "queue",
        items.map(({ file, previewUrl: _p, ...rest }): SavedItem => {
          void _p;
          return { ...rest, hasFile: !!file };
        }),
      );
      for (const it of items) {
        if (it.file && !savedFilesRef.current.has(it.id)) {
          savedFilesRef.current.add(it.id);
          void saveFile(it.id, it.file).then((ok) => {
            if (!ok) savedFilesRef.current.delete(it.id);
          });
        }
      }
    }, 400);
    return () => clearTimeout(t);
  }, [items, sessionLoaded]);

  useEffect(() => {
    if (!sessionLoaded) return;
    const t = setTimeout(() => void setValue("ui", { inputMode, linkText } satisfies SavedUi), 400);
    return () => clearTimeout(t);
  }, [inputMode, linkText, sessionLoaded]);

  // Every finished video goes into the History (kept even after the queue is cleared), with its video.
  const historySigRef = useRef(new Map<string, string>());
  useEffect(() => {
    void historyStore.load();
  }, []);
  useEffect(() => {
    if (!sessionLoaded) return;
    const list: (Partial<HistoryEntry> & { id: string })[] = [];
    const files = new Map<string, File>();
    for (const it of items) {
      if (it.status !== "done" || !it.prompt) continue;
      const sig = [it.finishedAt, it.prompt.length, !!it.onScreen, !!it.shots, !!it.audio, it.info?.followers, it.info?.views].join("|");
      if (historySigRef.current.get(it.id) === sig) continue;
      historySigRef.current.set(it.id, sig);
      const id = it.link ? linkKey(it.link) : `item:${it.id}`;
      list.push({
        id,
        title: itemBaseName(it),
        link: it.link,
        info: it.info,
        prompt: it.prompt,
        onScreen: it.onScreen,
        shots: it.shots,
        audio: it.audio,
        model: it.model,
        source: "app",
        createdAt: it.finishedAt,
      });
      if (it.file && !historyStore.get(id)?.hasFile) files.set(id, it.file);
    }
    if (list.length) void historyStore.upsert(list, files);
  }, [items, sessionLoaded]);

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
      if (added.length) {
        mutate((prev) => [...prev, ...added]);
        toast(`Added ${added.length} video${added.length === 1 ? "" : "s"}.`);
      }
      setNotice(skipped.length ? `Skipped ${skipped.length}: ${skipped.join(", ")}` : null);
      if (inputRef.current) inputRef.current.value = "";
    },
    [mutate, toast],
  );

  /** Accounts whose reel list is loading, so pasting the same profile twice doesn't list it twice. */
  const listingRef = useRef(new Set<string>());

  /** Adds every reel of an Instagram account (profile link), batch by batch while the list loads. */
  const addAccount = useCallback(
    async (account: string) => {
      const key = account.toLowerCase();
      if (listingRef.current.has(key)) return;
      listingRef.current.add(key);
      toast(`Listing @${account}'s reels with their views, likes and comments… (about 1 minute per 100 reels)`);
      let added = 0;
      try {
        const total = await listAccountReels(account, (reels) => {
          const have = new Set(itemsRef.current.flatMap((it) => (it.link ? [it.link, idFromUrl(it.link) ?? it.link] : [])));
          const fresh = reels.filter((r) => !have.has(r.url) && !have.has(r.code));
          if (!fresh.length) return;
          added += fresh.length;
          mutate((prev) => [
            ...prev,
            ...fresh.map(
              (r): QueueItem => ({
                id: crypto.randomUUID(),
                name: `@${account} · ${linkLabel(r.url)}`,
                link: r.url,
                listed: { views: r.views, likes: r.likes, comments: r.comments },
                path: "inline",
                status: "queued",
                stepStarts: {},
                stepEnds: {},
                attempt: 1,
              }),
            ),
          ]);
        });
        const what = `${added} reel${added === 1 ? "" : "s"} from @${account}`;
        const extra = total > added ? ` (${total - added} were already in the list)` : "";
        if (runningRef.current) toast(`Added ${what}${extra}. They'll run after the current videos.`);
        else toast(`Added ${what}${extra}.`, added ? { label: "Generate now", run: () => startRef.current() } : undefined);
      } catch (e) {
        setNotice(`@${account}: ${e instanceof Error ? e.message : String(e)}${added ? ` — ${added} reels were added before it stopped.` : ""}`);
      } finally {
        listingRef.current.delete(key);
      }
    },
    [mutate, toast],
  );

  /** Adds TikTok / Instagram links; returns how many were new. `from` names where they came from, for the toast. */
  const addLinks = useCallback(
    (text: string, from?: string): number => {
      const extracted = extractLinks(text);
      const skipped = extracted.skipped;
      // Profile links (instagram.com/<name>/ or /reels/) add every reel of the account.
      const accounts = extracted.links.map((l) => accountFromInput(l)).filter((a): a is string => !!a);
      for (const a of new Set(accounts)) void addAccount(a);
      const links = extracted.links.filter((l) => !accountFromInput(l));
      if (accounts.length && !links.length) {
        if (!from) setLinkText("");
        setNotice(null);
        return 0;
      }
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
      if (!links.length && !skipped.length) notes.push("No links found. Paste TikTok or Instagram links, one per line.");
      setNotice(notes.length ? notes.join(" ") : null);
      if (added.length) {
        if (!from) setLinkText("");
        const what = `${added.length} link${added.length === 1 ? "" : "s"}`;
        if (runningRef.current) toast(`Added ${what}${from ? ` from ${from}` : ""}. They'll run after the current videos.`);
        else toast(`Added ${what}${from ? ` from ${from}` : ""}.`, { label: "Generate now", run: () => startRef.current() });
      } else if (links.length) {
        toast(links.length === 1 ? "That link is already in the list." : "Those links are already in the list.");
      }
      return added.length;
    },
    [mutate, toast, addAccount],
  );

  const removeItem = useCallback(
    (id: string) => {
      const it = itemsRef.current.find((x) => x.id === id);
      if (!it || it.status === "running") return;
      if (it.previewUrl) URL.revokeObjectURL(it.previewUrl);
      savedFilesRef.current.delete(id);
      void deleteFiles([id]);
      mutate((prev) => prev.filter((x) => x.id !== id));
    },
    [mutate],
  );

  const clearAll = useCallback(() => {
    if (runningRef.current) return;
    const ids = itemsRef.current.map((it) => it.id);
    itemsRef.current.forEach((it) => it.previewUrl && URL.revokeObjectURL(it.previewUrl));
    savedFilesRef.current.clear();
    void deleteFiles(ids);
    mutate(() => []);
    setNotice(null);
    setRunStartedAt(null);
    toast(`Cleared ${ids.length} video${ids.length === 1 ? "" : "s"}.`);
  }, [mutate, toast]);

  // "Generate now" in a toast needs the latest startRunner, which is defined below.
  const startRef = useRef<() => void>(() => {});

  // ----- runner: processes queued items one by one, picking up items queued mid-run -----

  const startRunner = useCallback(async () => {
    if (runningRef.current) return;
    if (!apiKeys.length) {
      setSettingsOpen(true);
      return;
    }
    // Keep the pool (and what it learned about limits) unless the settings changed.
    const sig = JSON.stringify([apiKeys, model, autoSwitch]);
    if (poolRef.current?.sig !== sig) poolRef.current = { sig, pool: new ModelKeyPool(modelChain(model, autoSwitch), apiKeys) };
    const pool = poolRef.current.pool;
    const controller = new AbortController();
    abortRef.current = controller;
    runningRef.current = true;
    setRunning(true);
    setNotice(null);
    setRunStartedAt(Date.now());
    setNow(Date.now());
    const signal = controller.signal;
    let outOfQuota = false;

    /** Runs a side task (account stats / OCR) next to Gemini, showing its own timer; never throws. */
    const side = async <T,>(id: string, name: SideTaskName, fn: () => Promise<T>): Promise<T | undefined> => {
      const startedAt = Date.now();
      const set = (t: SideTask) => patch(id, (it) => ({ ...it, side: { ...it.side, [name]: t } }));
      set({ state: "running", startedAt });
      try {
        const v = await fn();
        set({ state: "done", startedAt, endedAt: Date.now() });
        return v;
      } catch (e) {
        if (!(signal.aborted || isAbortError(e))) {
          set({ state: "failed", startedAt, endedAt: Date.now(), note: e instanceof Error ? e.message : String(e) });
        }
        return undefined;
      }
    };

    const processItem = async (next: QueueItem) => {
      const id = next.id;
      patch(id, { ...freshRunState(), status: "running", startedAt: Date.now() });
      try {
        let file = next.file;
        if (next.link) {
          if (!file) {
            patch(id, (it) => applyEvent(it, { type: "step", step: "fetching" }, Date.now()));
            const reel = await fetchReel(next.link, signal);
            file = reel.file;
            patch(id, {
              file,
              previewUrl: URL.createObjectURL(file),
              info: reel.info ? withListedNumbers(reel.info, next.listed) : reel.info,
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
        const videoFile = file;
        const cur = itemsRef.current.find((it) => it.id === id);

        // Side tasks run at the same time as Gemini, so they add no waiting time.
        const account = cur?.info?.platform === "instagram" && cur.info.account && cur.info.followers === undefined
          ? side(id, "account", () => fetchAccountStats(cur.info!.account!, signal)).then((stats) =>
              patch(id, (it) => ({
                ...it,
                info: it.info ? withAccountStats(it.info, stats ?? null, stats ? undefined : it.side?.account?.note) : it.info,
              })),
            )
          : Promise.resolve();
        const ocr = cur?.onScreen && cur.shots
          ? Promise.resolve()
          : side(id, "ocr", () => readOnScreen(videoFile, apiKeys, signal)).then(
              (r) => r && patch(id, { onScreen: r.segments, shots: r.shots }),
            );
        const audio = cur?.audio
          ? Promise.resolve()
          : side(id, "audio", () => readAudio(videoFile, signal)).then((a) => a && patch(id, { audio: a }));

        const result = await generatePromptFromVideo({
          file: videoFile,
          pool,
          signal,
          onProgress: (ev) => patch(id, (it) => applyEvent(it, ev, Date.now())),
          getVideoOnly: () => muteVideo(videoFile, signal),
        });
        await Promise.all([account, ocr, audio]);
        patch(id, {
          status: "done",
          prompt: result.text,
          model: result.model,
          videoOnly: result.videoOnly,
          finishedAt: Date.now(),
          retry: undefined,
        });
      } catch (e) {
        // Every model and key is out of quota: the remaining videos would fail the same way,
        // so pause the whole queue (this video included) instead of burning through it.
        if (isAllLimitsError(e)) {
          patch(id, { status: "stopped", finishedAt: Date.now(), retry: undefined });
          if (!outOfQuota) {
            outOfQuota = true;
            mutate((prev) => prev.map((it) => (it.status === "queued" ? { ...it, status: "stopped" } : it)));
            const waiting = itemsRef.current.filter((it) => it.status === "stopped").length;
            setNotice(
              `${(e as Error).message} Paused with ${waiting} video${waiting === 1 ? "" : "s"} still to do — add another key or turn on auto-switch in Settings, or try again later, then press Generate.`,
            );
          }
          return;
        }
        const stopped = signal.aborted || isAbortError(e);
        patch(id, {
          status: stopped ? "stopped" : "failed",
          error: stopped ? undefined : e instanceof Error ? e.message : String(e),
          finishedAt: Date.now(),
          retry: undefined,
        });
      }
    };

    // Several workers, each taking the next queued video (items queued mid-run are picked up too).
    const worker = async (w: number) => {
      if (w > 0) await new Promise((r) => setTimeout(r, w * 1500)); // stagger the first requests
      while (!signal.aborted && !outOfQuota) {
        const next = itemsRef.current.find((it) => it.status === "queued");
        if (!next) break;
        await processItem(next); // marks it "running" synchronously, so the other worker skips it
        if (!signal.aborted && !outOfQuota) await new Promise((r) => setTimeout(r, PAUSE_BETWEEN_MS));
      }
    };

    try {
      await Promise.all(Array.from({ length: parallelFor(apiKeys.length) }, (_, w) => worker(w)));
    } finally {
      runningRef.current = false;
      abortRef.current = null;
      setRunning(false);
      setNow(Date.now());
    }
  }, [apiKeys, model, autoSwitch, patch, mutate]);

  const queueAndRun = useCallback(
    (pred: (it: QueueItem) => boolean) => {
      mutate((prev) => prev.map((it) => (pred(it) ? { ...it, ...freshRunState(), status: "queued" } : it)));
      void startRunner();
    },
    [mutate, startRunner],
  );

  const stop = useCallback(() => abortRef.current?.abort(), []);

  useEffect(() => {
    startRef.current = () => queueAndRun((it) => it.status === "stopped");
  }, [queueAndRun]);

  // ----- other ways to add: ?add= links, the browser extension, paste anywhere, drop anywhere -----

  useEffect(() => {
    if (!sessionLoaded) return;
    // http://localhost:3000/?add=<reel link> (bookmarklet, or the extension when the app isn't open yet)
    const params = new URLSearchParams(window.location.search);
    const adds = params.getAll("add");
    if (adds.length) {
      addLinks(adds.join("\n"), "the browser button");
      params.delete("add");
      const rest = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (rest ? `?${rest}` : ""));
    }
    // The extension's helper script on this page forwards reel links with window.postMessage.
    const onMessage = (e: MessageEvent) => {
      if (e.source !== window || e.origin !== window.location.origin) return;
      const d = e.data as { source?: string; type?: string; urls?: unknown; requestId?: string } | null;
      if (d?.source !== "v2p-extension" || d.type !== "add-links" || !Array.isArray(d.urls)) return;
      const added = addLinks(d.urls.filter((u): u is string => typeof u === "string").join("\n"), "the browser button");
      window.postMessage({ source: "v2p-app", type: "added", requestId: d.requestId, added }, window.location.origin);
    };
    window.addEventListener("message", onMessage);
    window.postMessage({ source: "v2p-app", type: "ready" }, window.location.origin);
    return () => window.removeEventListener("message", onMessage);
  }, [sessionLoaded, addLinks]);

  useEffect(() => {
    // Ctrl+V anywhere on the page (outside text fields): reel links or video files go straight into the queue.
    const onPaste = (e: ClipboardEvent) => {
      if ((e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable='true']")) return;
      const files = Array.from(e.clipboardData?.files ?? []).filter(isVideoFile);
      if (files.length) {
        e.preventDefault();
        addFiles(files);
        return;
      }
      const text = e.clipboardData?.getData("text") ?? "";
      if (extractLinks(text).links.length) {
        e.preventDefault();
        addLinks(text, "the clipboard");
      }
    };
    // Drop anywhere: video files, or a reel link dragged from another browser tab.
    let depth = 0;
    const hasPayload = (e: DragEvent) =>
      !!e.dataTransfer && Array.from(e.dataTransfer.types).some((t) => t === "Files" || t === "text/uri-list" || t === "text/plain");
    const onEnter = (e: DragEvent) => {
      if (!hasPayload(e)) return;
      depth++;
      setDragging(true);
    };
    const onLeave = () => {
      depth = Math.max(0, depth - 1);
      if (!depth) setDragging(false);
    };
    const onOver = (e: DragEvent) => {
      if (hasPayload(e)) e.preventDefault();
    };
    const onDrop = (e: DragEvent) => {
      depth = 0;
      setDragging(false);
      if (!e.dataTransfer) return;
      e.preventDefault();
      if (e.dataTransfer.files.length) addFiles(e.dataTransfer.files);
      else addLinks(e.dataTransfer.getData("text/uri-list") || e.dataTransfer.getData("text/plain"), "a dragged link");
    };
    document.addEventListener("paste", onPaste);
    window.addEventListener("dragenter", onEnter);
    window.addEventListener("dragleave", onLeave);
    window.addEventListener("dragover", onOver);
    window.addEventListener("drop", onDrop);
    return () => {
      document.removeEventListener("paste", onPaste);
      window.removeEventListener("dragenter", onEnter);
      window.removeEventListener("dragleave", onLeave);
      window.removeEventListener("dragover", onOver);
      window.removeEventListener("drop", onDrop);
    };
  }, [addFiles, addLinks]);

  // ----- derived stats -----

  const stats = useMemo(() => {
    const count = (s: ItemStatus) => items.filter((it) => it.status === s).length;
    const done = items.filter((it) => it.status === "done");
    const durations = done
      .filter((it) => it.startedAt && it.finishedAt)
      .map((it) => it.finishedAt! - it.startedAt!);
    const avg = durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null;
    const runningItems = items.filter((it) => it.status === "running");
    const queued = count("queued");
    let eta: number | null = null;
    if (avg !== null && running) {
      // Several videos run at once, so the remaining work is shared between the workers.
      const runningLeft = runningItems.reduce((sum, it) => sum + (it.startedAt ? Math.max(0, avg - (now - it.startedAt)) : avg), 0);
      eta = (runningLeft + queued * (avg + PAUSE_BETWEEN_MS)) / parallelFor(apiKeys.length);
    }
    return {
      total: items.length,
      done: done.length,
      failed: count("failed"),
      queued,
      stopped: count("stopped"),
      current: runningItems[0],
      runningItems,
      avg,
      eta,
    };
  }, [items, now, running, apiKeys.length]);

  const doneItems = useMemo(() => items.filter((it) => it.status === "done" && it.prompt), [items]);
  const allText = useMemo(
    () =>
      formatAllPrompts(
        doneItems.map((it) => ({ title: itemBaseName(it), prompt: it.prompt!, info: it.info, onScreen: it.onScreen, audio: it.audio, shots: it.shots })),
      ),
    [doneItems],
  );
  const csvText = useMemo(() => {
    const rows = doneItems
      .filter((it) => it.info)
      .map((it) => ({ info: it.info!, promptFile: `${itemBaseName(it)}.txt`, onScreen: it.onScreen, audio: it.audio, shots: it.shots }));
    return rows.length ? formatReelsCsv(rows) : "";
  }, [doneItems]);
  const linksInText = useMemo(() => extractLinks(linkText).links.length, [linkText]);

  const handleCopyAll = useCallback(async () => {
    if (!allText) return;
    await navigator.clipboard.writeText(allText);
    setCopiedAll(true);
    setTimeout(() => setCopiedAll(false), 1500);
  }, [allText]);

  const modelLabel = `${SUPPORTED_MODELS.find((m) => m.id === model)?.label.split(" — ")[0] ?? model}${
    autoSwitch ? " + auto-switch" : ""
  }${apiKeys.length > 1 ? `, ${apiKeys.length} keys` : ""}`;
  const single = items.length === 1;
  const pendingCount = stats.queued + stats.stopped;

  const counts: Record<Filter, number> = {
    all: items.length,
    running: stats.runningItems.length,
    waiting: stats.queued + stats.stopped,
    done: stats.done,
    failed: stats.failed,
  };
  const q = search.trim().toLowerCase();
  const visibleItems = items.filter((it) => {
    const inFilter =
      filter === "all" ||
      (filter === "running" && it.status === "running") ||
      (filter === "waiting" && (it.status === "queued" || it.status === "stopped")) ||
      (filter === "done" && it.status === "done") ||
      (filter === "failed" && it.status === "failed");
    if (!inFilter) return false;
    if (!q) return true;
    return [it.name, it.link, it.info?.account, it.info?.description, it.prompt]
      .filter(Boolean)
      .some((s) => s!.toLowerCase().includes(q));
  });

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="mx-auto flex w-full max-w-6xl items-center justify-between gap-3 px-4 pt-5 sm:px-6">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-[#6366f1] to-[#8b5cf6] text-white">
            <span className="text-sm font-bold">V2P</span>
          </div>
          <span className="hidden font-semibold tracking-tight sm:inline">Video to Prompt</span>
          {sessionLoaded && items.length > 0 && (
            <span className="hidden items-center gap-1 text-xs text-[var(--muted-foreground)] sm:inline-flex" title="Your queue, results and videos are saved in this browser, so a reload or restart loses nothing.">
              <HardDriveDownload size={12} /> Saved on this computer
            </span>
          )}
        </div>
        <nav className="flex rounded-xl border border-[var(--border)] bg-[var(--muted)]/50 p-0.5 text-sm" aria-label="Sections">
          {(
            [
              ["work", "Workspace"],
              ["history", `History${historyEntries.length ? ` (${historyEntries.length})` : ""}`],
            ] as const
          ).map(([v, label]) => (
            <button
              key={v}
              type="button"
              onClick={() => setView(v)}
              aria-current={view === v ? "page" : undefined}
              className={`rounded-lg px-3 py-1.5 transition ${view === v ? "bg-[var(--accent)] text-white" : "text-[var(--muted-foreground)] hover:text-[var(--foreground)]"}`}
            >
              {label}
            </button>
          ))}
        </nav>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setBrowserButtonOpen(true)}
            className="inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-sm text-[var(--muted-foreground)] transition hover:bg-white/5 hover:text-[var(--foreground)]"
          >
            <MousePointerClick size={16} />
            <span className="hidden sm:inline">Browser button</span>
          </button>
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

      {view === "history" && (
        <main className="mx-auto w-full max-w-6xl flex-1 px-4 py-6 sm:px-6">
          <HistoryPanel apiKeys={apiKeys} toast={toast} />
        </main>
      )}
      <main className={`mx-auto w-full max-w-6xl flex-1 gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(0,23rem)_minmax(0,1fr)] lg:items-start ${view === "work" ? "grid" : "hidden"}`}>
        {/* left: add + run controls — stays in view while the queue scrolls */}
        <aside className="space-y-4 lg:sticky lg:top-6">
          <div className="rounded-2xl border border-[var(--border)] bg-[var(--muted)]/50 p-3">
            <div className="mb-3 flex gap-1 rounded-xl bg-black/30 p-1 text-sm" role="tablist" aria-label="How to add videos">
              {(
                [
                  ["links", "Reel links", Link2],
                  ["files", "Video files", Upload],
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
              <div>
                <textarea
                  value={linkText}
                  onChange={(e) => setLinkText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) addLinks(linkText);
                  }}
                  rows={4}
                  placeholder={"One link per line:\nhttps://www.tiktok.com/@user/video/7300000000000000000\nhttps://www.instagram.com/reel/AbCdEfGhIjK/\nor a whole account: https://www.instagram.com/name/reels/"}
                  className="w-full resize-y rounded-lg border border-[var(--border)] bg-black/30 px-3 py-2 font-mono text-xs leading-relaxed outline-none placeholder:text-[var(--muted-foreground)]/60 focus:border-[var(--accent)]/60"
                  aria-label="TikTok or Instagram links"
                />
                <div className="mt-2 flex items-center justify-between gap-2">
                  <span className="text-xs text-[var(--muted-foreground)]">Ctrl+Enter to add</span>
                  <button
                    type="button"
                    onClick={() => addLinks(linkText)}
                    disabled={!linkText.trim()}
                    className={`${btn} bg-[var(--accent)] text-white hover:opacity-90`}
                  >
                    <Link2 size={14} /> {linksInText > 1 ? `Add ${linksInText} links` : "Add links"}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => inputRef.current?.click()}
                className="flex w-full flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed border-[var(--border)] bg-black/20 px-4 py-8 text-center transition hover:border-[var(--accent)]/60 hover:bg-black/30"
              >
                <Upload size={24} className="text-[var(--muted-foreground)]" />
                <span className="text-sm font-medium">Choose videos, or drop them anywhere</span>
                <span className="text-xs text-[var(--muted-foreground)]">MP4, MOV, WebM and more, up to 2 GB each</span>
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
          </div>

          {notice && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-sm text-amber-200" role="status">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span className="flex-1">{notice}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label="Dismiss">
                <X size={14} />
              </button>
            </div>
          )}

          {hydrated && !apiKeys.length && (
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-sm">
              <span className="text-amber-200">Add a free Gemini API key to generate prompts. </span>
              <button
                type="button"
                onClick={() => setSettingsOpen(true)}
                className="font-medium text-amber-100 underline-offset-2 hover:underline"
              >
                Open Settings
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
        </aside>

        {/* right: the queue */}
        <section className="min-w-0" aria-label="Videos">
          {!items.length ? (
            <EmptyState onBrowserButton={() => setBrowserButtonOpen(true)} onPasteLinks={() => setInputMode("links")} loading={!sessionLoaded} />
          ) : (
            <>
              <div className="mb-3 flex flex-wrap items-center gap-2">
                <div className="flex flex-wrap gap-1" role="tablist" aria-label="Filter videos">
                  {(
                    [
                      ["all", "All"],
                      ["running", "Working"],
                      ["waiting", "Waiting"],
                      ["done", "Done"],
                      ["failed", "Failed"],
                    ] as const
                  ).map(([f, label]) =>
                    f !== "all" && !counts[f] && filter !== f ? null : (
                      <button
                        key={f}
                        type="button"
                        role="tab"
                        aria-selected={filter === f}
                        onClick={() => setFilter(f)}
                        className={`rounded-full px-3 py-1 text-xs font-medium transition ${
                          filter === f
                            ? "bg-white/10 text-[var(--foreground)]"
                            : "text-[var(--muted-foreground)] hover:bg-white/5 hover:text-[var(--foreground)]"
                        }`}
                      >
                        {label} <span className="tabular-nums opacity-70">{counts[f]}</span>
                      </button>
                    ),
                  )}
                </div>
                <label className="relative ml-auto w-full sm:w-56">
                  <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
                  <input
                    type="search"
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search account, caption, prompt"
                    className="w-full rounded-lg border border-[var(--border)] bg-black/30 py-1.5 pl-8 pr-3 text-xs outline-none placeholder:text-[var(--muted-foreground)]/70 focus:border-[var(--accent)]/60"
                    aria-label="Search videos"
                  />
                </label>
              </div>

              <div className="space-y-3">
                {visibleItems.map((it) => (
                  <ItemCard
                    key={it.id}
                    item={it}
                    index={items.indexOf(it)}
                    total={items.length}
                    now={now}
                    single={single}
                    busy={running}
                    onRemove={() => removeItem(it.id)}
                    onRun={() => queueAndRun((x) => x.id === it.id)}
                  />
                ))}
                {!visibleItems.length && (
                  <p className="rounded-xl border border-dashed border-[var(--border)] px-4 py-8 text-center text-sm text-[var(--muted-foreground)]">
                    No videos match{q ? ` "${search.trim()}"` : ""}.{" "}
                    <button type="button" className="underline underline-offset-2 hover:text-[var(--foreground)]" onClick={() => { setFilter("all"); setSearch(""); }}>
                      Show all
                    </button>
                  </p>
                )}
              </div>
            </>
          )}
        </section>
      </main>

      <footer className="mx-auto flex w-full max-w-6xl flex-col items-center justify-between gap-2 px-6 py-6 text-xs text-[var(--muted-foreground)] sm:flex-row">
        <p>Open source, MIT license</p>
        <div className="flex items-center gap-4">
          <a href={GITHUB_URL} target="_blank" rel="noopener noreferrer" className="hover:text-[var(--foreground)]">
            GitHub
          </a>
          <span>Prompts by Google Gemini</span>
        </div>
      </footer>

      {dragging && (
        <div className="pointer-events-none fixed inset-3 z-40 flex items-center justify-center rounded-3xl border-2 border-dashed border-[var(--accent)] bg-[var(--background)]/80 backdrop-blur-sm">
          <div className="text-center">
            <Upload size={32} className="mx-auto text-[var(--accent)]" />
            <p className="mt-3 text-lg font-semibold">Drop to add</p>
            <p className="mt-1 text-sm text-[var(--muted-foreground)]">Video files, or a reel link dragged from another tab</p>
          </div>
        </div>
      )}

      <div className="fixed bottom-4 right-4 z-50 flex w-[min(22rem,calc(100vw-2rem))] flex-col gap-2" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className="flex items-center gap-3 rounded-xl border border-[var(--border)] bg-[var(--muted)] px-4 py-3 text-sm shadow-lg shadow-black/40">
            <Check size={14} className="shrink-0 text-[var(--success)]" />
            <span className="flex-1">{t.text}</span>
            {t.action && (
              <button
                type="button"
                onClick={() => {
                  t.action!.run();
                  setToasts((all) => all.filter((x) => x.id !== t.id));
                }}
                className="shrink-0 rounded-md bg-[var(--accent)] px-2.5 py-1 text-xs font-semibold text-white hover:opacity-90"
              >
                {t.action.label}
              </button>
            )}
          </div>
        ))}
      </div>

      <ApiKeyDialog
        open={settingsOpen}
        initialApiKeys={apiKeys}
        initialModel={model}
        initialAutoSwitch={autoSwitch}
        onClose={() => setSettingsOpen(false)}
        onSave={(keys, m, auto) => {
          saveApiKeys(keys);
          saveModel(m);
          saveAutoSwitch(auto);
          setApiKeys(keys);
          setModel(m);
          setAutoSwitch(auto);
          setSettingsOpen(false);
          toast("Settings saved.");
        }}
      />
      <BrowserButtonDialog open={browserButtonOpen} onClose={() => setBrowserButtonOpen(false)} />
    </div>
  );
}

/** What to do first: the three ways to add reels. */
function EmptyState({ onBrowserButton, onPasteLinks, loading }: { onBrowserButton: () => void; onPasteLinks: () => void; loading: boolean }) {
  if (loading) {
    return (
      <div className="flex items-center gap-2 px-2 py-16 text-sm text-[var(--muted-foreground)]">
        <Loader2 size={14} className="animate-spin" /> Loading your last session…
      </div>
    );
  }
  const ways = [
    {
      Icon: ClipboardPaste,
      title: "Paste reel links",
      text: "Copy a TikTok or Instagram link and press Ctrl+V anywhere on this page, or paste a whole list in Reel links.",
      action: { label: "Open Reel links", run: onPasteLinks },
    },
    {
      Icon: MousePointerClick,
      title: "Add from TikTok or Instagram",
      text: "A button on the reel you're watching sends it here in one click, even while a batch is running.",
      action: { label: "Set up the browser button", run: onBrowserButton },
    },
    {
      Icon: Upload,
      title: "Drop video files",
      text: "Drag videos from your computer onto this page. Your own recordings work too.",
    },
  ];
  return (
    <div className="px-1 pt-2 lg:pt-6">
      <h1 className="max-w-xl text-3xl font-semibold leading-tight tracking-tight sm:text-4xl">Turn reels into prompts you can reuse.</h1>
      <p className="mt-3 max-w-xl text-[var(--muted-foreground)]">
        Each video comes back as a time-coded prompt for Veo, Sora, Seedance or Kling, with the text shown on screen in
        every scene, plus the reel&apos;s stats in a file you can keep.
      </p>
      <ul className="mt-8 grid gap-3 sm:grid-cols-3">
        {ways.map(({ Icon, title, text, action }) => (
          <li key={title} className="flex flex-col rounded-2xl border border-[var(--border)] bg-[var(--muted)]/40 p-4">
            <Icon size={18} className="text-[var(--accent)]" />
            <h2 className="mt-3 text-sm font-semibold">{title}</h2>
            <p className="mt-1 flex-1 text-xs leading-relaxed text-[var(--muted-foreground)]">{text}</p>
            {action && (
              <button type="button" onClick={action.run} className="mt-3 self-start text-xs font-medium text-[var(--accent)] hover:underline">
                {action.label}
              </button>
            )}
          </li>
        ))}
      </ul>
      <p className="mt-6 text-xs text-[var(--muted-foreground)]">
        Your queue and results are saved in this browser, so closing the tab or restarting the computer loses nothing.
      </p>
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
    runningItems: QueueItem[];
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
        {cur && <div className="h-full animate-pulse bg-[var(--accent)]" style={{ width: seg(stats.runningItems.length) }} />}
      </div>

      <dl className="mt-3 grid grid-cols-3 gap-2 text-center">
        <Stat label="Done" value={stats.done} tone="text-[var(--success)]" />
        <Stat label="Failed" value={stats.failed} tone={stats.failed ? "text-[var(--danger)]" : undefined} />
        <Stat label="Waiting" value={stats.queued + stats.stopped} />
        <Stat label="Elapsed" value={props.runElapsed ? formatDuration(props.runElapsed) : "—"} />
        <Stat label="Avg / video" value={stats.avg !== null ? formatDuration(stats.avg) : "—"} />
        <Stat label="Time left" value={stats.eta !== null ? `~${formatDuration(stats.eta)}` : "—"} />
      </dl>

      {stats.runningItems.length > 0 && (
        <div className="mt-3 space-y-1 rounded-lg bg-black/40 px-3 py-2 text-sm">
          {stats.runningItems.map((it) => (
            <div key={it.id} className="flex items-center gap-2">
              <Loader2 size={14} className="shrink-0 animate-spin text-[var(--accent)]" />
              <span className="min-w-0 truncate">
                <span className="text-[var(--muted-foreground)]">Now: </span>
                {it.name}
                <span className="text-[var(--muted-foreground)]">
                  {" "}
                  — {it.retry ? "waiting to retry" : it.step ? STEP_LABEL[it.step].toLowerCase() : "starting"} ·{" "}
                  {it.startedAt ? formatDuration(now - it.startedAt) : ""}
                </span>
              </span>
            </div>
          ))}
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
      <dt className="text-[11px] text-[var(--muted-foreground)]">{label}</dt>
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
    await navigator.clipboard.writeText(promptWithOnScreen(item.prompt, item.onScreen, item.audio, item.shots));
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

          {item.side && <SideTasks item={item} now={now} />}

          {item.switchNote && item.status === "running" && (
            <p className="mt-2 rounded-lg border border-sky-500/30 bg-sky-500/10 px-3 py-1.5 text-xs text-sky-200">
              Switched: {item.switchNote}
            </p>
          )}

          {item.retry && <RetryNotice retry={item.retry} now={now} />}

          {item.status === "done" && item.model && (
            <p className="mt-2 text-[11px] text-[var(--muted-foreground)]">
              Written by {item.model}
              {item.videoOnly && " — picture only (this model can't hear audio, so no dialogue or music)"}
              {item.switchNote && ` · auto-switched: ${item.switchNote}`}
            </p>
          )}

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
                  onClick={() =>
                    downloadText(`${itemBaseName(item)}.txt`, formatPromptFile(item.prompt ?? "", item.info, item.onScreen, item.audio, item.shots))
                  }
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
          {item.audio && (
            <div className="mb-3 border-b border-[var(--border)] pb-3">
              <h4 className="mb-1 text-xs font-semibold text-[var(--muted-foreground)]">Audio</h4>
              <p className="whitespace-pre-wrap font-mono text-xs leading-relaxed">{formatAudioBlock(item.audio, item.info)}</p>
            </div>
          )}
          {item.onScreen && (
            <div className="mb-3 border-b border-[var(--border)] pb-3">
              <h4 className="mb-1 text-xs font-semibold text-[var(--muted-foreground)]">
                On-screen text
              </h4>
              <p className="whitespace-pre-wrap font-mono text-xs leading-relaxed">{formatOnScreenText(item.onScreen)}</p>
            </div>
          )}
          {item.shots && (
            <div className="mb-3 border-b border-[var(--border)] pb-3">
              <h4 className="mb-1 text-xs font-semibold text-[var(--muted-foreground)]">Scenes and cuts</h4>
              <p className="whitespace-pre-wrap font-mono text-xs leading-relaxed">{formatScenes(item.prompt, item.shots)}</p>
            </div>
          )}
          <p className="whitespace-pre-wrap text-sm leading-relaxed">{promptWithOnScreen(item.prompt, item.onScreen, item.audio, item.shots)}</p>
          <a
            href={seegenLink(promptWithOnScreen(item.prompt, item.onScreen, item.audio, item.shots))}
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

const SIDE_LABEL: Record<SideTaskName, string> = { account: "Account stats", ocr: "On-screen text and cuts", audio: "Sounds and voice" };

/** Account stats and on-screen text run alongside Gemini; each shows its own state and timer. */
function SideTasks({ item, now }: { item: QueueItem; now: number }) {
  const entries = (Object.entries(item.side ?? {}) as [SideTaskName, SideTask][]).filter(([, t]) => t);
  if (!entries.length) return null;
  return (
    <div className="mt-1.5 flex flex-wrap gap-x-4 gap-y-1 text-xs">
      {entries.map(([name, t]) => {
        const secs = formatDuration((t.endedAt ?? now) - t.startedAt);
        const a = item.audio;
        const extra =
          t.state !== "done"
            ? ""
            : name === "ocr" && item.onScreen
              ? ` · ${item.onScreen.length} line${item.onScreen.length === 1 ? "" : "s"}${item.shots ? ` · ${item.shots.length} shot${item.shots.length === 1 ? "" : "s"}` : ""}`
              : name === "audio" && a
                ? ` · ${a.noAudio ? "no sound" : [a.music ? `music${a.music.bpm ? ` ${a.music.bpm} BPM` : ""}` : "no music", `${a.voice.length} voice`, `${a.effects.length} effects`].join(", ")}`
                : "";
        return (
          <span key={name} className={`inline-flex items-center gap-1 ${t.state === "failed" ? "text-amber-200" : ""}`} title={t.note}>
            {t.state === "running" ? (
              <Loader2 size={12} className="animate-spin text-[var(--accent)]" />
            ) : t.state === "done" ? (
              <Check size={12} className="text-[var(--success)]" />
            ) : (
              <AlertTriangle size={12} />
            )}
            {SIDE_LABEL[name]}
            <span className="tabular-nums text-[var(--muted-foreground)]">
              {secs}
              {extra}
            </span>
            {t.state === "failed" && t.note && <span className="text-[var(--muted-foreground)]">— {t.note.slice(0, 90)}</span>}
          </span>
        );
      })}
      <span className="text-[var(--muted-foreground)]/70">(run alongside Gemini)</span>
    </div>
  );
}

function ReelDetails({ info }: { info: ReelInfo }) {
  const [showCaption, setShowCaption] = useState(false);
  const fmt = (n?: number) => (typeof n === "number" ? n.toLocaleString("en-US") : null);
  const stats: [typeof Eye, string, string | null][] = [
    [Users, "followers", fmt(info.followers)],
    [LayoutGrid, "total posts", fmt(info.postsCount)],
    [CalendarClock, "latest post", info.latestPostDate ?? null],
    [Eye, "views", fmt(info.views)],
    [Heart, "likes", fmt(info.likes)],
    [MessageCircle, "comments", fmt(info.comments)],
    [Share2, "shares", fmt(info.shares)],
    [Bookmark, "saves", fmt(info.saves)],
    [Music, "sound", info.music ?? null],
    [Calendar, "posted", info.uploadDate ?? null],
    [Clock, "duration", typeof info.duration === "number" ? `${Math.round(info.duration)}s` : null],
  ];
  const shown = stats.filter(([, , v]) => v !== null);
  const missing = stats
    .filter(([, label, v]) => v === null && ["followers", "total posts", "views", "shares"].includes(label))
    .map(([, l]) => l);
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
      {info.accountNote && (
        <p className="mt-1 text-[11px] text-amber-200/90">Account stats: {info.accountNote}</p>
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
      case "profile":
        return `Looking up the account's followers and latest post (instaloader)… ${since}`;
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
      {retry.model ?? "Gemini"} is busy ({retry.reason ?? `${retry.status} ${RETRY_REASON[retry.status] ?? "error"}`}) —
      attempt {retry.attempt} of {retry.maxAttempts} {left > 0 ? `in ${left}s` : "now…"}
      {retry.status !== 429 && retry.attempt === retry.maxAttempts && ", then the next model"}
    </p>
  );
}
