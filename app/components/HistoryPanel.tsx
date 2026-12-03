"use client";

import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Download,
  Eye,
  FileText,
  FolderOpen,
  Heart,
  Loader2,
  MessageCircle,
  RefreshCw,
  Search,
  Square,
  Trash2,
  Users,
} from "lucide-react";
import {
  canUpdate,
  entriesFromFiles,
  entryLink,
  isReelGone,
  fileKey,
  historyStore,
  missingDetails,
  noHistory,
  MISSING_LABEL,
  type HistoryEntry,
} from "../lib/history";
import { fetchAccountStats, fetchReel, fetchReelDetails, readAudio, readOnScreen } from "../lib/local-api";
import { deleteFiles, loadFile, saveFile } from "../lib/persist";
import {
  commentAnalysisReport,
  formatAllPrompts,
  formatPromptFile,
  formatReelsCsv,
  hashtags,
  promptFromFile,
  withAccountStats,
  type ReelInfo,
} from "../lib/reel-format";

const btn =
  "inline-flex items-center gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition disabled:cursor-not-allowed disabled:opacity-50";
const btnGhost = `${btn} border border-[var(--border)] text-[var(--muted-foreground)] hover:bg-white/5 hover:text-[var(--foreground)]`;
const btnPrimary = `${btn} bg-[var(--accent)] text-white hover:opacity-90`;

type Filter = "all" | "missing" | "app" | "import";

function download(filename: string, text: string, type = "text/plain;charset=utf-8") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

const fmt = (n?: number) => (typeof n === "number" ? n.toLocaleString("en-US") : null);
const defined = <T extends object>(o: T): Partial<T> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null)) as Partial<T>;

interface Progress {
  done: number;
  total: number;
  /** Prompts being updated right now: what each is doing. */
  active: Record<string, { title: string; step: string }>;
}

/** Prompts updated at the same time (the server limits Instagram and the CPU-heavy steps on its side). */
const HISTORY_PARALLEL = 4;

/**
 * Brings one history entry up to what the tool reads today: fresh reel numbers (views, likes, comments,
 * description/hashtags), followers, then — from the saved (or re-downloaded) video — on-screen text with its
 * look, the camera cuts and the audio. Each step that fails is noted; the others still run.
 */
async function updateEntry(
  e: HistoryEntry,
  opts: { keys: string[]; signal: AbortSignal; refreshNumbers: boolean; onStep: (s: string) => void },
): Promise<{ patch: Partial<HistoryEntry>; notes: string[] }> {
  const { signal, onStep } = opts;
  const miss = missingDetails(e);
  const notes: string[] = [];
  const patch: Partial<HistoryEntry> = {};
  let info: ReelInfo | undefined = e.info;
  let gone = /not found/i.test(info?.accountNote ?? "") || !!e.unavailable;
  // Some imported prompts kept the reel's details but not its link: rebuild it so the reel can be fetched.
  const link = entryLink(e);
  if (link && !e.link) patch.link = link;
  const reelGone = (msg: string) => {
    if (!isReelGone(msg)) return false;
    patch.unavailable = msg;
    gone = true;
    return true;
  };

  if (link && !gone && (opts.refreshNumbers || miss.includes("stats") || miss.includes("views"))) {
    onStep("reel details");
    try {
      const fresh = await fetchReelDetails(link, signal);
      info = { ...(info ?? fresh), ...defined(fresh), followers: info?.followers ?? fresh.followers, postsCount: info?.postsCount, latestPostDate: info?.latestPostDate ?? fresh.latestPostDate };
      patch.detailsAt = Date.now();
    } catch (err) {
      if (signal.aborted) throw err;
      if (!reelGone((err as Error).message)) notes.push(`reel details: ${(err as Error).message}`);
    }
  }
  if (info?.platform === "instagram" && info.account && info.followers === undefined && !gone) {
    onStep("followers");
    try {
      info = withAccountStats(info, await fetchAccountStats(info.account, signal));
    } catch (err) {
      if (signal.aborted) throw err;
      info = withAccountStats(info, null, (err as Error).message);
      notes.push(`followers: ${(err as Error).message}`);
    }
  }
  if (info) patch.info = info;

  const needText = miss.includes("text") || miss.includes("font") || miss.includes("cuts");
  const needAudio = miss.includes("audio") || miss.includes("song"); // the song comes with the audio step
  if (needText || needAudio) {
    let file = e.hasFile ? await loadFile(fileKey(e.id)) : undefined;
    if (!file && link && !gone) {
      onStep("downloading the video");
      try {
        file = (await fetchReel(link, signal)).file;
        if (await saveFile(fileKey(e.id), file)) patch.hasFile = true;
      } catch (err) {
        if (signal.aborted) throw err;
        if (!reelGone((err as Error).message)) notes.push(`video: ${(err as Error).message}`);
      }
    }
    if (!file) {
      if (gone && patch.unavailable) notes.push(patch.unavailable);
      else if (!gone && !link) notes.push("no video or link to read on-screen text, cuts and audio from (import its folder with the video)");
    } else {
      const video = file;
      onStep([needText && "on-screen text and cuts", needAudio && "audio"].filter(Boolean).join(" + "));
      // Text/cuts and audio are read at the same time (separate workers on the server).
      await Promise.all([
        needText &&
          (async () => {
            try {
              const r = await readOnScreen(video, opts.keys, signal);
              // Only the cuts were missing: keep the text already read (with its described look).
              const textMissing = miss.includes("text") || miss.includes("font");
              const restyled = r.segments.every((s) => (s.blocks ?? []).every((b) => b.style));
              if (textMissing && (restyled || miss.includes("text"))) patch.onScreen = r.segments;
              else if (textMissing) notes.push("text look: not described (add a Gemini key in Settings)");
              if (r.shots) patch.shots = r.shots;
            } catch (err) {
              if (signal.aborted) throw err;
              notes.push(`on-screen text: ${(err as Error).message}`);
            }
          })(),
        needAudio &&
          (async () => {
            try {
              patch.audio = await readAudio(video, signal);
            } catch (err) {
              if (signal.aborted) throw err;
              notes.push(`audio: ${(err as Error).message}`);
            }
          })(),
      ]);
    }
  }
  return { patch, notes };
}

export function HistoryPanel({ apiKeys, toast }: { apiKeys: string[]; toast: (text: string) => void }) {
  const entries = useSyncExternalStore(historyStore.subscribe, historyStore.getAll, noHistory);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [refreshNumbers, setRefreshNumbers] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [problems, setProblems] = useState<Record<string, string[]>>({});
  const [importing, setImporting] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const folderRef = useRef<HTMLInputElement | null>(null);
  const filesRef = useRef<HTMLInputElement | null>(null);

  const withMissing = useMemo(() => entries.filter((e) => missingDetails(e).length), [entries]);
  // Only the ones an update can complete: the rest have no saved video and no link, or the reel was deleted.
  const updatable = useMemo(() => withMissing.filter(canUpdate), [withMissing]);
  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter((e) => {
      if (filter === "missing" && !missingDetails(e).length) return false;
      if ((filter === "app" || filter === "import") && e.source !== filter) return false;
      if (!q) return true;
      return [e.title, e.info?.account, e.info?.accountName, e.info?.description, e.link, e.prompt]
        .filter(Boolean)
        .some((s) => s!.toLowerCase().includes(q));
    });
  }, [entries, query, filter]);

  const runUpdate = useCallback(
    async (list: HistoryEntry[]) => {
      if (abortRef.current || !list.length) return;
      const controller = new AbortController();
      abortRef.current = controller;
      let ok = 0;
      let finished = 0;
      let next = 0;
      const setStep = (id: string, title: string, step: string | null) =>
        setProgress((p) => {
          const active = { ...(p?.active ?? {}) };
          if (step === null) delete active[id];
          else active[id] = { title, step };
          return { done: finished, total: list.length, active };
        });
      // Several prompts at once: the server spaces out Instagram requests and caps the CPU-heavy steps itself,
      // so the network waits of one prompt overlap with the text/audio reading of another.
      const worker = async () => {
        while (!controller.signal.aborted && next < list.length) {
          const e = list[next++];
          const title = e.info?.account ? `@${e.info.account}` : e.title;
          setStep(e.id, title, "starting");
          try {
            const { patch, notes } = await updateEntry(historyStore.get(e.id) ?? e, {
              keys: apiKeys,
              signal: controller.signal,
              refreshNumbers,
              onStep: (step) => setStep(e.id, title, step),
            });
            historyStore.patch(e.id, patch);
            setProblems((all) => ({ ...all, [e.id]: notes }));
            if (!notes.length) ok++;
          } catch (err) {
            if (!controller.signal.aborted) setProblems((all) => ({ ...all, [e.id]: [(err as Error).message] }));
          }
          finished++;
          setStep(e.id, title, null);
        }
      };
      try {
        await Promise.all(Array.from({ length: Math.min(HISTORY_PARALLEL, list.length) }, worker));
      } finally {
        abortRef.current = null;
        setProgress(null);
      }
      toast(controller.signal.aborted ? "Update stopped." : `Updated ${ok} of ${list.length}${ok < list.length ? " (see the notes on the others)" : ""}.`);
    },
    [apiKeys, refreshNumbers, toast],
  );

  const importFolder = useCallback(
    async (files: FileList | null) => {
      if (!files?.length) return;
      setImporting(true);
      try {
        const { entries: found, videos, skipped } = await entriesFromFiles(Array.from(files), promptFromFile);
        if (!found.length) {
          toast(`No prompts found${skipped ? ` (${skipped} other .txt files skipped)` : ""}. Pick prompt .txt files, ALL_PROMPTS.txt files, or a folder with them.`);
          return;
        }
        const added = await historyStore.upsert(found, videos, { fillOnly: true });
        toast(`Imported ${found.length} prompt${found.length === 1 ? "" : "s"} (${added} new, ${found.length - added} updated), ${videos.size} with their video.`);
      } finally {
        setImporting(false);
        if (folderRef.current) folderRef.current.value = "";
        if (filesRef.current) filesRef.current.value = "";
      }
    },
    [toast],
  );

  const setFolderInput = useCallback((el: HTMLInputElement | null) => {
    folderRef.current = el;
    // Lets the file picker choose a whole folder (not a standard React prop).
    el?.setAttribute("webkitdirectory", "");
  }, []);

  const titleOf = (e: HistoryEntry) => e.title;
  const allText = () => formatAllPrompts(shown.map((e) => ({ title: titleOf(e), prompt: e.prompt, info: e.info, onScreen: e.onScreen, audio: e.audio, shots: e.shots })));
  const withInfo = shown.filter((e) => e.info);

  return (
    <section className="space-y-4">
      <div className="rounded-2xl border border-[var(--border)] bg-[var(--muted)]/50 p-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-lg font-semibold">History</h2>
            <p className="text-sm text-[var(--muted-foreground)]">
              Every prompt made with this tool, kept on this computer even after you clear the queue.{" "}
              {entries.length} prompt{entries.length === 1 ? "" : "s"}
              {withMissing.length ? `, ${withMissing.length} missing details added in later updates` : ", all up to date"}
              {withMissing.length > updatable.length
                ? ` (${withMissing.length - updatable.length} can't be updated: no saved video or link, or the reel was deleted)`
                : ""}
              .
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <label
              className={`${btnGhost} cursor-pointer`}
              title="Pick prompt .txt files or ALL_PROMPTS.txt files you downloaded (several at once), plus their .reels.json and videos if you have them"
            >
              {importing ? <Loader2 size={14} className="animate-spin" /> : <FileText size={14} />}
              Import files
              <input
                ref={filesRef}
                type="file"
                multiple
                accept=".txt,.json,video/*"
                className="hidden"
                onChange={(e) => void importFolder(e.target.files)}
              />
            </label>
            <label className={`${btnGhost} cursor-pointer`} title="Pick a folder made by the batch script (or the video folder with its prompts inside)">
              {importing ? <Loader2 size={14} className="animate-spin" /> : <FolderOpen size={14} />}
              Import folder
              <input ref={setFolderInput} type="file" multiple className="hidden" onChange={(e) => void importFolder(e.target.files)} />
            </label>
            <button
              type="button"
              className={btnPrimary}
              disabled={!!progress || !updatable.length}
              title={withMissing.length > updatable.length ? `${withMissing.length - updatable.length} can't be updated: no saved video and no link, or the reel was deleted` : undefined}
              onClick={() => void runUpdate(updatable)}
            >
              <RefreshCw size={14} /> Update missing ({updatable.length})
            </button>
          </div>
        </div>

        <label className="mt-3 flex items-center gap-2 text-xs text-[var(--muted-foreground)]">
          <input type="checkbox" checked={refreshNumbers} onChange={(e) => setRefreshNumbers(e.target.checked)} />
          Also refresh views, likes and comments (they change over time) when updating
        </label>
        {refreshNumbers && (
          <button type="button" className={`${btnGhost} mt-2`} disabled={!!progress || !shown.some((e) => entryLink(e) && !e.unavailable)} onClick={() => void runUpdate(shown.filter((e) => entryLink(e) && !e.unavailable))}>
            <RefreshCw size={14} /> Refresh numbers of the {shown.filter((e) => entryLink(e) && !e.unavailable).length} shown reels
          </button>
        )}

        {progress && (
          <div className="mt-3 rounded-xl bg-black/30 p-3 text-sm">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-2">
                <Loader2 size={14} className="animate-spin text-[var(--accent)]" />
                Updated {progress.done} of {progress.total} · {Object.keys(progress.active).length} at once
              </span>
              <button type="button" className={btnGhost} onClick={() => abortRef.current?.abort()}>
                <Square size={12} /> Stop
              </button>
            </div>
            <ul className="mt-2 space-y-0.5 text-xs text-[var(--muted-foreground)]">
              {Object.entries(progress.active).map(([id, a]) => (
                <li key={id} className="truncate">
                  {a.title}: {a.step}
                </li>
              ))}
            </ul>
            <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div className="h-full bg-[var(--accent)] transition-all" style={{ width: `${(100 * progress.done) / progress.total}%` }} />
            </div>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="relative min-w-[12rem] flex-1">
            <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--muted-foreground)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search account, description, prompt…"
              className="w-full rounded-lg border border-[var(--border)] bg-black/30 py-2 pl-8 pr-3 text-sm outline-none focus:border-[var(--accent)]"
            />
          </div>
          {(
            [
              ["all", `All (${entries.length})`],
              ["missing", `Missing details (${withMissing.length})`],
              ["app", "Made in the app"],
              ["import", "Imported"],
            ] as [Filter, string][]
          ).map(([f, label]) => (
            <button
              key={f}
              type="button"
              onClick={() => setFilter(f)}
              className={`rounded-lg px-2.5 py-1.5 text-xs ${filter === f ? "bg-[var(--accent)]/20 text-[var(--foreground)]" : "text-[var(--muted-foreground)] hover:bg-white/5"}`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="mt-3 flex flex-wrap gap-2">
          <button type="button" className={btnGhost} disabled={!shown.length} onClick={() => download("ALL_PROMPTS.txt", allText())}>
            <Download size={14} /> All {shown.length} prompts (.txt)
          </button>
          <button
            type="button"
            className={btnGhost}
            disabled={!withInfo.length}
            onClick={() =>
              download(
                "reels.csv",
                formatReelsCsv(withInfo.map((e) => ({ info: e.info!, promptFile: `${titleOf(e)}.txt`, onScreen: e.onScreen, audio: e.audio, shots: e.shots }))),
                "text/csv;charset=utf-8",
              )
            }
          >
            <Download size={14} /> Reel stats (.csv)
          </button>
          <button
            type="button"
            className={btnGhost}
            disabled={withInfo.filter((e) => e.info!.comments !== undefined).length < 3}
            onClick={() =>
              download(
                "COMMENTS_VS_TEXT.md",
                commentAnalysisReport(withInfo.map((e) => ({ name: titleOf(e), info: e.info!, onScreen: e.onScreen, shots: e.shots }))),
                "text/markdown;charset=utf-8",
              )
            }
          >
            <Download size={14} /> Comments report (.md)
          </button>
        </div>
      </div>

      {!entries.length && (
        <div className="rounded-2xl border border-dashed border-[var(--border)] p-8 text-center text-sm text-[var(--muted-foreground)]">
          <FileText size={28} className="mx-auto mb-2" />
          No prompts yet. Finished videos appear here automatically. To add older ones, use <b>Import files</b> on the ALL_PROMPTS.txt files you downloaded, or <b>Import folder</b> on a batch-script folder.
        </div>
      )}

      <ul className="space-y-3">
        {shown.map((e) => {
          const miss = missingDetails(e);
          const isOpen = open.has(e.id);
          const i = e.info;
          const tags = hashtags(i?.description);
          const notes = problems[e.id];
          return (
            <li key={e.id} className="rounded-2xl border border-[var(--border)] bg-[var(--muted)]/40 p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-medium">
                    {i?.account ? `@${i.account}` : e.title}
                    <span className="ml-2 text-xs font-normal text-[var(--muted-foreground)]">
                      {i ? (i.platform === "tiktok" ? "TikTok" : i.platform === "instagram" ? "Instagram" : "") : "Video file"}
                      {i?.uploadDate ? ` · posted ${i.uploadDate}` : ""} · made {new Date(e.createdAt).toLocaleDateString()}
                      {e.model ? ` · ${e.model}` : ""}
                      {e.source === "import" ? " · imported" : ""}
                    </span>
                  </p>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums">
                    {(
                      [
                        [Eye, "views", fmt(i?.views)],
                        [Heart, "likes", fmt(i?.likes)],
                        [MessageCircle, "comments", fmt(i?.comments)],
                        [Users, "followers", fmt(i?.followers)],
                      ] as const
                    )
                      .filter(([, , v]) => v)
                      .map(([Icon, label, v]) => (
                        <span key={label} className="inline-flex items-center gap-1">
                          <Icon size={11} className="text-[var(--muted-foreground)]" />
                          {v} <span className="text-[var(--muted-foreground)]">{label}</span>
                        </span>
                      ))}
                    {tags.length > 0 && <span className="text-[var(--muted-foreground)]">{tags.slice(0, 5).join(" ")}</span>}
                  </div>
                  {miss.length > 0 ? (
                    <p className="mt-1.5 flex flex-wrap items-center gap-1 text-[11px]">
                      <span className="text-amber-200/90">Missing:</span>
                      {miss.map((m) => (
                        <span key={m} className="rounded-md bg-amber-500/15 px-1.5 py-0.5 text-amber-100">
                          {MISSING_LABEL[m]}
                        </span>
                      ))}
                    </p>
                  ) : (
                    <p className="mt-1.5 inline-flex items-center gap-1 text-[11px] text-[var(--success)]">
                      <Check size={11} /> All details
                    </p>
                  )}
                  {e.unavailable && !e.hasFile && miss.length > 0 && (
                    <p className="mt-1 text-[11px] text-[var(--muted-foreground)]">
                      Can&apos;t be completed: this reel is no longer on {i?.platform === "tiktok" ? "TikTok" : "Instagram"}. Import its folder if you still have the video.
                    </p>
                  )}
                  {!e.unavailable && !canUpdate(e) && miss.length > 0 && (
                    <p className="mt-1 text-[11px] text-[var(--muted-foreground)]">
                      Can&apos;t be completed: no saved video and no link. Import its folder with the video to add the rest.
                    </p>
                  )}
                  {notes && notes.length > 0 && (
                    <p className="mt-1 flex items-start gap-1 text-[11px] text-amber-200/90">
                      <AlertTriangle size={11} className="mt-0.5 shrink-0" /> {notes.join(" · ")}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    className={btnGhost}
                    onClick={() =>
                      setOpen((s) => {
                        const n = new Set(s);
                        if (n.has(e.id)) n.delete(e.id);
                        else n.add(e.id);
                        return n;
                      })
                    }
                  >
                    <ChevronDown size={14} className={`transition ${isOpen ? "rotate-180" : ""}`} /> {isOpen ? "Hide" : "View"}
                  </button>
                  <button
                    type="button"
                    className={btnGhost}
                    disabled={!!progress || (!miss.length && !(refreshNumbers && e.link))}
                    onClick={() => void runUpdate([e])}
                    title={miss.length ? `Add: ${miss.map((m) => MISSING_LABEL[m]).join(", ")}` : "Refresh the numbers"}
                  >
                    <RefreshCw size={14} /> Update
                  </button>
                  <button
                    type="button"
                    className={btnGhost}
                    onClick={() => download(`${titleOf(e)}.txt`, formatPromptFile(e.prompt, e.info, e.onScreen, e.audio, e.shots))}
                  >
                    <Download size={14} /> .txt
                  </button>
                  <button
                    type="button"
                    className={btnGhost}
                    disabled={!!progress}
                    aria-label="Delete from history"
                    onClick={() => {
                      if (!window.confirm(`Delete ${i?.account ? `@${i.account}` : e.title} from the history? Its prompt and saved video are removed from this browser.`)) return;
                      historyStore.remove([e.id]);
                      void deleteFiles([fileKey(e.id)]);
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              </div>
              {isOpen && (
                <pre className="mt-3 max-h-[32rem] overflow-auto whitespace-pre-wrap rounded-xl bg-black/30 p-4 font-mono text-xs leading-relaxed">
                  {formatPromptFile(e.prompt, e.info, e.onScreen, e.audio, e.shots)}
                </pre>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
