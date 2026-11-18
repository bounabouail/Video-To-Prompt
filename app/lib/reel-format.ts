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

/** The details block that goes above the prompt in each .txt file. */
export function formatReelHeader(info: ReelInfo): string {
  const handle = info.account ? `@${info.account}` : "n/a";
  const name = info.accountName && info.accountName !== info.account ? ` (${info.accountName})` : "";
  const lines = [
    `LINK: ${info.url}`,
    `PLATFORM: ${PLATFORM_NAME[info.platform]}`,
    `ACCOUNT: ${handle}${name}`,
    `FOLLOWERS: ${num(info.followers)}`,
    `POSTED: ${info.uploadDate ?? "n/a"}`,
    `DURATION: ${typeof info.duration === "number" ? `${Math.round(info.duration)}s` : "n/a"}`,
    `VIEWS: ${num(info.views)}`,
    `LIKES: ${num(info.likes)}`,
    `COMMENTS: ${num(info.comments)}`,
    `SHARES: ${num(info.shares)}`,
    `SAVES: ${num(info.saves)}`,
  ];
  const missing = (["views", "shares", "followers"] as const).filter((k) => info[k] === undefined);
  if (missing.length && info.platform !== "other") {
    lines.push(`NOTE: ${missing.join(", ")} not available — ${PLATFORM_NAME[info.platform]} doesn't expose them to the free method (yt-dlp, no login).`);
  }
  lines.push("DESCRIPTION:", info.description?.trim() || "(none)");
  return lines.join("\n");
}

/** Full contents of one video's .txt file. */
export function formatPromptFile(prompt: string, info?: ReelInfo): string {
  if (!info) return `${prompt.trim()}\n`;
  return `${formatReelHeader(info)}\n\nPROMPT:\n${prompt.trim()}\n`;
}

/** ALL_PROMPTS.txt: every video's file, each under a title line. */
export function formatAllPrompts(entries: { title: string; prompt: string; info?: ReelInfo }[]): string {
  return entries
    .map((e) => `==================== ${e.title} ====================\n\n${formatPromptFile(e.prompt, e.info)}`)
    .join("\n\n");
}

/** Strip a details header (if any) from a saved .txt and return just the prompt. */
export function promptFromFile(text: string): string {
  const i = text.indexOf("\nPROMPT:\n");
  return (i >= 0 ? text.slice(i + "\nPROMPT:\n".length) : text).trim();
}

const CSV_COLUMNS = [
  "link", "platform", "account", "account_name", "followers", "posted", "duration_s",
  "views", "likes", "comments", "shares", "saves", "description", "prompt_file",
] as const;

function csvCell(v: unknown): string {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** reels.csv: one row per reel, for sorting/filtering in a spreadsheet. */
export function formatReelsCsv(rows: { info: ReelInfo; promptFile: string }[]): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const { info, promptFile } of rows) {
    lines.push(
      [
        info.url, PLATFORM_NAME[info.platform], info.account, info.accountName, info.followers,
        info.uploadDate, info.duration !== undefined ? Math.round(info.duration) : undefined,
        info.views, info.likes, info.comments, info.shares, info.saves, info.description, promptFile,
      ].map(csvCell).join(","),
    );
  }
  // BOM so Excel opens accented captions/emoji correctly.
  return "﻿" + lines.join("\r\n") + "\r\n";
}
