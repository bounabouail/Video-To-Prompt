// Reel details + the .txt layout, shared by the web app and scripts/batch-prompts.mjs.
// Keep this file free of imports so Node can load it directly.

export type Platform = "tiktok" | "instagram" | "other";

export interface ReelInfo {
  url: string;
  platform: Platform;
  id?: string;
  account?: string; // handle, without @
  accountName?: string; // display name
  followers?: number;
  /** Total posts on the account (Instagram only returns it to logged-in visitors). */
  postsCount?: number;
  /** The account's most recent post (YYYY-MM-DD). */
  latestPostDate?: string;
  /** Why account stats are missing, when the lookup failed. */
  accountNote?: string;
  views?: number;
  likes?: number;
  comments?: number;
  shares?: number;
  saves?: number;
  description?: string;
  uploadDate?: string; // YYYY-MM-DD
  duration?: number; // seconds
}

export function detectPlatform(url: string): Platform {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === "tiktok.com" || host.endsWith(".tiktok.com")) return "tiktok";
    if (host === "instagram.com" || host.endsWith(".instagram.com")) return "instagram";
  } catch {
    // not a URL
  }
  return "other";
}

/** Pull TikTok / Instagram links out of pasted text (one per line, or mixed with other text). */
export function extractLinks(text: string): { links: string[]; skipped: string[] } {
  const found = text.match(/https?:\/\/[^\s"'<>]+/g) ?? [];
  const links: string[] = [];
  const skipped: string[] = [];
  const seen = new Set<string>();
  for (const raw of found) {
    const url = raw.replace(/[),.;]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    (detectPlatform(url) === "other" ? skipped : links).push(url);
  }
  return { links, skipped };
}

/** Instagram reel shortcode or TikTok video id from the URL, when it is in the URL. */
export function idFromUrl(url: string): string | undefined {
  const ig = url.match(/instagram\.com\/(?:[^/]+\/)?(?:reels?|p|tv)\/([A-Za-z0-9_-]+)/i);
  if (ig) return ig[1];
  const tt = url.match(/tiktok\.com\/.*\/(?:video|photo)\/(\d+)/i);
  if (tt) return tt[1];
  return undefined;
}

const PLATFORM_NAME: Record<Platform, string> = { tiktok: "TikTok", instagram: "Instagram", other: "Other" };

function num(n: number | undefined): string {
  return typeof n === "number" ? n.toLocaleString("en-US") : "n/a";
}

/** Merge account stats (from instaloader) into a reel's details; keeps existing values when the lookup has none. */
export function withAccountStats(
  info: ReelInfo,
  stats: { followers?: number; postsCount?: number; latestPostDate?: string } | null,
  note?: string,
): ReelInfo {
  return {
    ...info,
    followers: stats?.followers ?? info.followers,
    postsCount: stats?.postsCount ?? info.postsCount,
    latestPostDate: stats?.latestPostDate ?? info.latestPostDate,
    accountNote: note,
  };
}

/** The details block that goes above the prompt in each .txt file. */
export function formatReelHeader(info: ReelInfo): string {
  const handle = info.account ? `@${info.account}` : "n/a";
  const name = info.accountName && info.accountName !== info.account ? ` (${info.accountName})` : "";
  const lines = [
    `LINK: ${info.url}`,
    `PLATFORM: ${PLATFORM_NAME[info.platform]}`,
    `ACCOUNT: ${handle}${name}`,
    `FOLLOWERS: ${num(info.followers)}`,
    `ACCOUNT TOTAL POSTS: ${num(info.postsCount)}`,
    `ACCOUNT LATEST POST: ${info.latestPostDate ?? "n/a"}`,
    `POSTED: ${info.uploadDate ?? "n/a"}`,
    `DURATION: ${typeof info.duration === "number" ? `${Math.round(info.duration)}s` : "n/a"}`,
    `VIEWS: ${num(info.views)}`,
    `LIKES: ${num(info.likes)}`,
    `COMMENTS: ${num(info.comments)}`,
    `SHARES: ${num(info.shares)}`,
    `SAVES: ${num(info.saves)}`,
  ];
  const labels: Record<string, string> = { views: "views", shares: "shares", followers: "followers", postsCount: "total posts" };
  const missing = (["views", "shares", "followers", "postsCount"] as const).filter((k) => info[k] === undefined).map((k) => labels[k]);
  if (missing.length && info.platform !== "other") {
    lines.push(`NOTE: ${missing.join(", ")} not available — ${PLATFORM_NAME[info.platform]} doesn't show them to logged-out visitors (free method).`);
  }
  if (info.accountNote) lines.push(`ACCOUNT LOOKUP: ${info.accountNote}`);
  lines.push("DESCRIPTION:", info.description?.trim() || "(none)");
  return lines.join("\n");
}

/** Text shown on screen (captions, hooks, CTAs) between `start` and `end` seconds. */
export interface OnScreenSegment {
  start: number;
  end: number;
  text: string;
}

/** "0-4s: Do NOT let a tradesman see this.." — one line per caption, like the prompt's time codes. */
export function formatOnScreenText(segments: OnScreenSegment[]): string {
  if (!segments.length) return "(no text detected)";
  return segments.map((s) => `${Math.floor(s.start)}-${Math.max(Math.ceil(s.end), Math.floor(s.start) + 1)}s: ${s.text}`).join("\n");
}

const ON_SCREEN_MARK = " On-screen text: ";
const BEAT_RE = /^\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*s\s*:/;

/** Removes on-screen text previously added by promptWithOnScreen (so re-exporting never doubles it). */
export function stripOnScreen(prompt: string): string {
  return prompt
    .split("\n")
    .map((line) => {
      const i = line.indexOf(ON_SCREEN_MARK);
      return BEAT_RE.test(line) && i >= 0 ? line.slice(0, i).trimEnd() : line;
    })
    .join("\n");
}

/**
 * Adds the on-screen text to each scene of the prompt, by time:
 *   "0-4s: A worker slides on LED glasses… On-screen text: "Do NOT let a tradesman see this..".
 * A caption goes into every scene it is visible in; text that falls between scenes goes to the nearest one.
 */
export function promptWithOnScreen(prompt: string, segments?: OnScreenSegment[]): string {
  const clean = stripOnScreen(prompt.trim());
  if (!segments?.length) return clean;
  const lines = clean.split("\n");
  const beats = lines
    .map((line, idx) => {
      const m = line.match(BEAT_RE);
      return m ? { idx, start: Number(m[1]), end: Number(m[2]) } : null;
    })
    .filter((b): b is { idx: number; start: number; end: number } => b !== null && b.end > b.start);
  if (!beats.length) return clean; // no time codes to match against; the ON-SCREEN TEXT block still lists it

  const perBeat = new Map<number, string[]>();
  const add = (beatIdx: number, text: string) => {
    const list = perBeat.get(beatIdx) ?? [];
    if (!list.includes(text)) list.push(text);
    perBeat.set(beatIdx, list);
  };
  for (const seg of segments) {
    const visible = beats.filter((b) => {
      const overlap = Math.min(seg.end, b.end) - Math.max(seg.start, b.start);
      return overlap >= Math.min(0.5, (seg.end - seg.start) / 2);
    });
    if (visible.length) {
      for (const b of visible) add(b.idx, seg.text);
    } else {
      const mid = (seg.start + seg.end) / 2;
      const nearest = beats.reduce((best, b) =>
        Math.abs((b.start + b.end) / 2 - mid) < Math.abs((best.start + best.end) / 2 - mid) ? b : best,
      );
      add(nearest.idx, seg.text);
    }
  }
  return lines
    .map((line, idx) => {
      const texts = perBeat.get(idx);
      if (!texts) return line;
      const sep = /[.!?"”]$/.test(line.trimEnd()) ? "" : ".";
      const quote = (t: string) => (t.includes('"') ? `'${t}'` : `"${t}"`);
      return `${line.trimEnd()}${sep}${ON_SCREEN_MARK}${texts.map(quote).join(", ")}.`;
    })
    .join("\n");
}

/**
 * Full contents of one video's .txt file: details (links), the on-screen text timeline (when read),
 * then the prompt with each scene's on-screen text added to it.
 */
export function formatPromptFile(prompt: string, info?: ReelInfo, onScreen?: OnScreenSegment[]): string {
  const parts: string[] = [];
  if (info) parts.push(formatReelHeader(info));
  if (onScreen) parts.push(`ON-SCREEN TEXT:\n${formatOnScreenText(onScreen)}`);
  const body = promptWithOnScreen(prompt, onScreen);
  if (!parts.length) return `${body}\n`;
  return `${parts.join("\n\n")}\n\nPROMPT:\n${body}\n`;
}

/** ALL_PROMPTS.txt: every video's file, each under a title line. */
export function formatAllPrompts(
  entries: { title: string; prompt: string; info?: ReelInfo; onScreen?: OnScreenSegment[] }[],
): string {
  return entries
    .map((e) => `==================== ${e.title} ====================\n\n${formatPromptFile(e.prompt, e.info, e.onScreen)}`)
    .join("\n\n");
}

/** Strip a details header (if any) and added on-screen text from a saved .txt; returns the original prompt. */
export function promptFromFile(text: string): string {
  const i = text.indexOf("\nPROMPT:\n");
  return stripOnScreen((i >= 0 ? text.slice(i + "\nPROMPT:\n".length) : text).trim());
}

const CSV_COLUMNS = [
  "link", "platform", "account", "account_name", "followers", "account_total_posts", "account_latest_post", "posted", "duration_s",
  "views", "likes", "comments", "shares", "saves", "description", "on_screen_text", "prompt_file",
] as const;

function csvCell(v: unknown): string {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** reels.csv: one row per reel, for sorting/filtering in a spreadsheet. */
export function formatReelsCsv(rows: { info: ReelInfo; promptFile: string; onScreen?: OnScreenSegment[] }[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const { info, promptFile, onScreen } of rows) {
    lines.push(
      [
        info.url, PLATFORM_NAME[info.platform], info.account, info.accountName, info.followers,
        info.postsCount, info.latestPostDate, info.uploadDate, info.duration !== undefined ? Math.round(info.duration) : undefined,
        info.views, info.likes, info.comments, info.shares, info.saves, info.description,
        onScreen?.map((s) => s.text).join(" | "), promptFile,
      ].map(csvCell).join(","),
    );
  }
  // BOM so Excel opens accented captions/emoji correctly.
  return "﻿" + lines.join("\r\n") + "\r\n";
}
