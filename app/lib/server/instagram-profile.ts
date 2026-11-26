// Server-side only: an Instagram account's public stats (followers, latest post date, and total posts
// when Instagram returns it) via instaloader, through scripts/ig_profile.py.
// Used by app/api/profile/route.ts and scripts/batch-prompts.mjs. Node built-ins only.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { siteLimiter } from "./limit.ts";

export interface InstagramProfile {
  username: string;
  followers?: number;
  postsCount?: number;
  latestPostDate?: string; // YYYY-MM-DD
  isPrivate?: boolean;
}

// Give up quickly: a lookup normally takes 5–20s, and a slow Instagram shouldn't hold up the reel.
// Failed lookups are noted on the reel and retried by the next `--enrich` run instead.
const TIMEOUT_MS = 45_000;
const CACHE_MS = 6 * 60 * 60 * 1000;
const cache = new Map<string, { at: number; value: InstagramProfile }>();
const inFlight = new Map<string, Promise<InstagramProfile>>();
let pythonCmd: string[] | null = null;

function run(cmd: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8" } });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr += d));
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function findPython(): Promise<string[]> {
  if (pythonCmd) return pythonCmd;
  for (const c of [["python"], ["py"], ["python3"]]) {
    try {
      const r = await run(c[0], ["-c", "import instaloader; print('ok')"], 30_000);
      if (r.code === 0 && r.stdout.includes("ok")) return (pythonCmd = c);
    } catch {
      // not available this way
    }
  }
  throw new Error("instaloader is not installed. Install it with:  python -m pip install -U instaloader");
}

/** Your Instagram login (cookies.txt), the same file yt-dlp uses (see ytdlp.ts instagramCookiesFile). */
function cookiesFile(projectRoot?: string): string | null {
  const p = process.env.INSTAGRAM_COOKIES_FILE?.trim() || path.join(projectRoot ?? process.env.V2P_ROOT ?? process.cwd(), "instagram-cookies.txt");
  return fs.existsSync(p) ? p : null;
}

function scriptPath(projectRoot?: string): string {
  const p = path.join(projectRoot ?? process.cwd(), "scripts", "ig_profile.py");
  if (!fs.existsSync(p)) throw new Error(`Missing ${p}`);
  return p;
}

/** Looks up an Instagram account once per 6 hours (results are cached per process). */
export function fetchInstagramProfile(username: string, projectRoot?: string): Promise<InstagramProfile> {
  const key = username.replace(/^@/, "").toLowerCase();
  if (!/^[a-z0-9._]{1,30}$/.test(key)) return Promise.reject(new Error(`Not an Instagram username: ${username}`));
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return Promise.resolve(hit.value);
  const pending = inFlight.get(key);
  if (pending) return pending;

  // No in-run retry: when Instagram is slow, a second attempt mostly doubled the wait (seen in the logs).
  const p = lookupOnce(key, projectRoot).finally(() => inFlight.delete(key));
  inFlight.set(key, p);
  return p;
}

async function lookupOnce(key: string, projectRoot?: string): Promise<InstagramProfile> {
  {
    const py = await findPython();
    const cookies = cookiesFile(projectRoot);
    // Shares the Instagram limit with reel downloads, so many videos at once don't flood Instagram.
    const r = await siteLimiter("instagram").run(() =>
      run(py[0], [...py.slice(1), scriptPath(projectRoot), key, ...(cookies ? ["--cookies", cookies] : [])], TIMEOUT_MS),
    );
    const line = r.stdout.trim().split(/\r?\n/).pop() ?? "";
    let out: Record<string, unknown>;
    try {
      out = JSON.parse(line);
    } catch {
      const err = new Error(
        r.code === null ? "Instagram is rate-limiting account lookups (timed out)." : `instaloader failed: ${(r.stderr || line).slice(-200)}`,
      );
      (err as Error & { transient?: boolean }).transient = r.code === null;
      throw err;
    }
    if (typeof out.error === "string") {
      const err = new Error(out.error);
      (err as Error & { transient?: boolean }).transient = out.transient === true;
      throw err;
    }
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
    const value: InstagramProfile = {
      username: typeof out.username === "string" ? out.username : key,
      followers: num(out.followers),
      postsCount: num(out.postsCount),
      latestPostDate: typeof out.latestPostDate === "string" ? out.latestPostDate : undefined,
      isPrivate: typeof out.isPrivate === "boolean" ? out.isPrivate : undefined,
    };
    cache.set(key, { at: Date.now(), value });
    return value;
  }
}
