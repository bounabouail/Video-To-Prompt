// Server-side only: downloads TikTok / Instagram reels and reads their public stats with
// yt-dlp (https://github.com/yt-dlp/yt-dlp). Used by app/api/reel/route.ts and
// scripts/batch-prompts.mjs. Only Node built-ins and type-only imports, so Node can load it directly.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { Platform, ReelInfo } from "../reel-format";

const TIMEOUT_MS = 3 * 60 * 1000;

/** True for http(s) links on tiktok.com or instagram.com (incl. vm./vt. short links). */
export function isAllowedReelUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const host = u.hostname.toLowerCase();
    return [ "tiktok.com", "instagram.com" ].some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function run(cmd: string, args: string[], timeoutMs = TIMEOUT_MS, signal?: AbortSignal): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    // No shell: the URL is passed as a plain argument, never interpreted.
    const child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const kill = () => child.kill();
    const timer = setTimeout(kill, timeoutMs);
    signal?.addEventListener("abort", kill, { once: true });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", kill);
      resolve({ code, stdout, stderr });
    });
  });
}

/**
 * Optional: YTDLP_COOKIES_FROM_BROWSER=chrome (or edge, firefox…) lets yt-dlp use that browser's
 * login, for reels Instagram hides from logged-out visitors. Off unless the user sets it.
 */
function cookieArgs(): string[] {
  const b = process.env.YTDLP_COOKIES_FROM_BROWSER?.trim();
  return b ? ["--cookies-from-browser", b] : [];
}

let cachedCmd: string[] | null = null;

/** Finds a working yt-dlp: YTDLP_CMD, the yt-dlp executable, or the Python module. */
export async function findYtDlp(): Promise<string[]> {
  if (cachedCmd) return cachedCmd;
  const candidates: string[][] = [];
  if (process.env.YTDLP_CMD) candidates.push(process.env.YTDLP_CMD.split(" ").filter(Boolean));
  candidates.push(["yt-dlp"], ["python", "-m", "yt_dlp"], ["py", "-m", "yt_dlp"], ["python3", "-m", "yt_dlp"]);
  for (const c of candidates) {
    try {
      const r = await run(c[0], [...c.slice(1), "--version"], 30_000);
      if (r.code === 0 && /\d{4}\.\d/.test(r.stdout)) {
        cachedCmd = c;
        return c;
      }
    } catch {
      // not installed this way
    }
  }
  throw new Error("yt-dlp is not installed. Install it with:  python -m pip install -U yt-dlp");
}

/** Temporary network failures (seen in the logs: "curl: (28) Connection timed out"). Worth one retry. */
function isNetworkError(stderr: string): boolean {
  return /timed out|TransportError|Connection (reset|refused|aborted)|Temporary failure in name resolution|getaddrinfo|Remote end closed/i.test(stderr);
}

/** Runs yt-dlp, retrying once after a pause when the failure was a network hiccup. */
async function runWithNetworkRetry(cmd: string[], args: string[], signal?: AbortSignal): Promise<RunResult> {
  const first = await run(cmd[0], [...cmd.slice(1), ...args], TIMEOUT_MS, signal);
  if (first.code === 0 || signal?.aborted || !isNetworkError(first.stderr)) return first;
  await new Promise((r) => setTimeout(r, 5000));
  return run(cmd[0], [...cmd.slice(1), ...args], TIMEOUT_MS, signal);
}

function friendlyYtDlpError(stderr: string, url: string): string {
  const err = stderr.split(/\r?\n/).filter((l) => l.startsWith("ERROR")).pop() ?? stderr.trim().split(/\r?\n/).pop() ?? "";
  if (isNetworkError(stderr)) {
    const site = /tiktok/i.test(url) ? "TikTok" : "Instagram";
    return `Couldn't reach ${site} (connection timed out, tried twice). Check your internet connection and retry.`;
  }
  if (/empty media response|login required|rate-limit reached|requested content is not available|cookies/i.test(err)) {
    return (
      "Instagram didn't show this reel to a logged-out visitor (it may be age-restricted or limited, or Instagram is " +
      "rate-limiting). Try again later, or set YTDLP_COOKIES_FROM_BROWSER=chrome in .env.local to use your browser's login."
    );
  }
  if (/private/i.test(err)) return `This post is private. (${url})`;
  if (/unable to extract|impersonat/i.test(err) && /tiktok/i.test(url)) {
    return `TikTok blocked the request. Updating yt-dlp usually fixes it: python -m pip install -U "yt-dlp[default,curl-cffi]". Details: ${err}`;
  }
  if (/not available|removed|404/i.test(err)) return `This video is unavailable or was removed. (${url})`;
  return err.replace(/^ERROR:\s*/, "") || `yt-dlp failed for ${url}`;
}

function platformOf(extractorKey: string | undefined, url: string): Platform {
  const k = (extractorKey ?? "").toLowerCase();
  if (k.includes("tiktok")) return "tiktok";
  if (k.includes("instagram")) return "instagram";
  return /tiktok\.com/i.test(url) ? "tiktok" : /instagram\.com/i.test(url) ? "instagram" : "other";
}

function n(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

/** Map a yt-dlp info JSON to the fields we keep. */
export function toReelInfo(d: Record<string, unknown>, inputUrl: string): ReelInfo {
  const platform = platformOf(d.extractor_key as string | undefined, inputUrl);
  const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
  // yt-dlp labels these differently per site:
  //   TikTok:    uploader = @handle,      channel = display name
  //   Instagram: channel  = @handle,      uploader = display name
  const [account, accountName] =
    platform === "tiktok" ? [str(d.uploader), str(d.channel)] : [str(d.channel) ?? str(d.uploader), str(d.uploader)];
  const date = typeof d.upload_date === "string" && /^\d{8}$/.test(d.upload_date)
    ? `${d.upload_date.slice(0, 4)}-${d.upload_date.slice(4, 6)}-${d.upload_date.slice(6, 8)}`
    : undefined;
  // Prefer the canonical page URL for Instagram/TikTok; keep the user's link otherwise.
  const pageUrl = typeof d.webpage_url === "string" && isAllowedReelUrl(d.webpage_url) ? d.webpage_url : inputUrl;
  return {
    url: pageUrl,
    platform,
    id: typeof d.id === "string" ? d.id : undefined,
    account: account?.replace(/^@/, ""),
    accountName,
    followers: n(d.channel_follower_count),
    views: n(d.view_count),
    likes: n(d.like_count),
    comments: n(d.comment_count),
    shares: n(d.repost_count),
    saves: n(d.save_count),
    description: typeof d.description === "string" ? d.description : typeof d.title === "string" ? d.title : undefined,
    uploadDate: date,
    duration: n(d.duration),
  };
}

/** Public stats only — no download. */
export async function fetchReelInfo(url: string, signal?: AbortSignal): Promise<ReelInfo> {
  if (!isAllowedReelUrl(url)) throw new Error(`Not a TikTok or Instagram link: ${url}`);
  const cmd = await findYtDlp();
  const r = await runWithNetworkRetry(cmd, [...cookieArgs(), "-J", "--skip-download", "--no-playlist", "--no-progress", "--", url], signal);
  if (r.code !== 0) throw new Error(friendlyYtDlpError(r.stderr, url));
  return toReelInfo(JSON.parse(r.stdout), url);
}

/** Downloads the reel (video + audio merged to mp4) into outDir and returns its stats and file path. */
export async function downloadReel(
  url: string,
  outDir: string,
  signal?: AbortSignal,
): Promise<{ info: ReelInfo; filePath: string }> {
  if (!isAllowedReelUrl(url)) throw new Error(`Not a TikTok or Instagram link: ${url}`);
  const cmd = await findYtDlp();
  fs.mkdirSync(outDir, { recursive: true });
  const args = [
    ...cookieArgs(),
    "--no-playlist",
    "--no-progress",
    "--write-info-json",
    "-f", "bv*+ba/b",
    // Prefer H.264 (plays in every browser; TikTok offers it, Instagram only has VP9) at ≤1280px.
    "-S", "vcodec:h264,res:1280,acodec:aac",
    "--merge-output-format", "mp4",
    "-o", path.join(outDir, "%(extractor)s_%(id)s.%(ext)s"),
    "--print", "after_move:filepath",
    "--", url,
  ];
  const r = await runWithNetworkRetry(cmd, args, signal);
  if (signal?.aborted) throw new DOMException("Stopped", "AbortError");
  if (r.code !== 0) throw new Error(friendlyYtDlpError(r.stderr, url));
  const filePath = r.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
  if (!filePath || !fs.existsSync(filePath)) throw new Error(`yt-dlp finished but no video file was found for ${url}`);
  const infoPath = filePath.replace(/\.[^.\\/]+$/, "") + ".info.json";
  const raw = fs.existsSync(infoPath) ? JSON.parse(fs.readFileSync(infoPath, "utf8")) : {};
  const info = toReelInfo(raw, url);
  if (info.duration === undefined) info.duration = await probeDuration(filePath);
  return { info, filePath };
}

/** Instagram often omits duration; read it from the file with ffprobe when available. */
export async function probeDuration(filePath: string): Promise<number | undefined> {
  try {
    const r = await run("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", filePath], 30_000);
    const d = parseFloat(r.stdout);
    return Number.isFinite(d) && d > 0 ? d : undefined;
  } catch {
    return undefined; // ffprobe not installed
  }
}
