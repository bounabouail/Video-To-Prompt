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
  /** The reel's sound as the platform names it, e.g. `"original sound" by tiff` (TikTok only). */
  music?: string;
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

/** One reel from an account's Reels tab, with the numbers the list shows (see scripts/ig_reels_list.py). */
export interface ListedReel {
  code: string;
  url: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  pinned: boolean;
  commentsOff: boolean;
  countsHidden: boolean;
}

/** "pickaro.us", "@pickaro.us" or an instagram.com/<name>/ (or /reels/) link → the account name, else null. */
export function accountFromInput(text: string): string | null {
  const t = text.trim();
  const m = t.match(/^(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:reels\/?)?(?:[?#].*)?$/i);
  if (m) return ["reel", "reels", "p", "tv", "stories", "explore"].includes(m[1].toLowerCase()) ? null : m[1];
  const at = t.match(/^@?([A-Za-z0-9._]{1,30})$/);
  return at ? at[1] : null;
}

/** The account list's numbers win over a reel page's: they are fresher, and views are always there. */
export function withListedNumbers(info: ReelInfo, listed?: Pick<ListedReel, "views" | "likes" | "comments"> | null): ReelInfo {
  if (!listed) return info;
  const out = { ...info };
  if (listed.views != null) out.views = listed.views;
  if (listed.likes != null) out.likes = listed.likes;
  if (listed.comments != null) out.comments = listed.comments;
  return out;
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

/** Hashtags in a description, in order, without duplicates: ["#travel", "#travelhacks"]. */
export function hashtags(text?: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of (text ?? "").matchAll(/#[\p{L}\p{N}_]+/gu)) {
    const key = m[0].toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(m[0]);
    }
  }
  return out;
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
    lines.push(`NOTE: ${missing.join(", ")} not available — ${PLATFORM_NAME[info.platform]} doesn't show them${info.platform === "instagram" && info.views === undefined ? " to logged-out visitors (add instagram-cookies.txt for views)" : " for free"}.`);
  }
  if (info.accountNote) lines.push(`ACCOUNT LOOKUP: ${info.accountNote}`);
  const tags = hashtags(info.description);
  lines.push(`HASHTAGS: ${tags.length ? `${tags.join(" ")} (${tags.length})` : "(none)"}`);
  lines.push("DESCRIPTION:", info.description?.trim() || "(none)");
  return lines.join("\n");
}

/** How a caption looks, as described by an AI vision model from its crop (app/lib/text-style.ts). */
export interface TextStyle {
  font?: string; // closest well-known font, e.g. "Proxima Nova"
  category?: string; // sans-serif, serif, script, handwritten, display, monospace
  weight?: string; // light, regular, semibold, bold, black
  color?: string;
  outline?: string | null;
  shadow?: string | null;
  background?: string | null; // e.g. "white rounded box"
}

/** One caption block (stacked lines that belong together) as measured in the frame (scripts/ocr_video.py). */
export interface TextBlock {
  text: string;
  /** [x0, y0, x1, y1] as fractions of the frame. */
  box: [number, number, number, number];
  position: string; // "top center", "bottom left"...
  heightPct: number; // line height, % of the frame height
  px1080: number; // line height in px on a 1080-px-wide canvas (≈ font size to recreate it)
  size: string; // small, medium, large, extra large
  lines: number;
  caps: boolean;
  /** Its number on the crop sheet sent for the font description. */
  sheet?: number;
  style?: TextStyle;
}

/** Text shown on screen (captions, hooks, CTAs) between `start` and `end` seconds. */
export interface OnScreenSegment {
  start: number;
  end: number;
  text: string;
  blocks?: TextBlock[];
}

/** One camera shot: the time between two cuts (PySceneDetect). */
export interface Shot {
  start: number;
  end: number;
}

const s1 = (n: number) => (Math.round(n * 10) / 10).toFixed(1);

/** "bold Proxima Nova (sans-serif), white, black outline, on a white box" */
export function styleLabel(st?: TextStyle): string {
  if (!st) return "";
  const font = [st.weight, st.font, st.category && st.font && !st.font.toLowerCase().includes(st.category) ? `(${st.category})` : !st.font ? st.category : ""]
    .filter(Boolean)
    .join(" ");
  const look = [st.color, st.outline && `${st.outline} outline`, st.shadow && `${st.shadow} shadow`, st.background && `on ${st.background}`].filter(Boolean);
  return [font, ...look].filter(Boolean).join(", ");
}

/** "top center · large, 90 px · 2 lines · ALL CAPS · bold Proxima Nova (sans-serif), white, black outline" */
export function blockLabel(b: TextBlock, commonStyle?: string): string {
  const style = styleLabel(b.style);
  return [
    b.position,
    `${b.size}, ${b.px1080} px`,
    b.lines > 1 ? `${b.lines} lines` : "",
    b.caps ? "ALL CAPS" : "",
    style !== commonStyle ? style : "",
  ].filter(Boolean).join(" · ");
}

/** The look most captions share; captions with that look don't repeat it. */
export function commonTextStyle(segments?: OnScreenSegment[]): string | undefined {
  return mostCommon((segments ?? []).flatMap((s) => s.blocks ?? []).map((b) => styleLabel(b.style)).filter(Boolean));
}

function mostCommon<T>(values: T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: T | undefined;
  let n = 0;
  for (const [v, c] of counts) if (c > n) [best, n] = [v, c];
  return best;
}

/** One line on the overall caption look: where it usually sits, how big, which font. */
export function textStyleSummary(segments: OnScreenSegment[]): string | null {
  const blocks = segments.flatMap((s) => s.blocks ?? []);
  if (!blocks.length) return null;
  const px = blocks.map((b) => b.px1080).sort((a, b) => a - b);
  const style = commonTextStyle(segments);
  return [
    `mostly ${mostCommon(blocks.map((b) => b.position))}`,
    `text ${px[0]}-${px[px.length - 1]} px tall on a 1080-px-wide frame (median ${px[Math.floor(px.length / 2)]} px)`,
    style ?? "",
  ].filter(Boolean).join(" · ");
}

/**
 * "0-4s: Do NOT let a tradesman see this.." — one line per caption, like the prompt's time codes, followed by
 * where it sits, its size and its font when known.
 */
export function formatOnScreenText(segments: OnScreenSegment[]): string {
  if (!segments.length) return "(no text detected)";
  const lines: string[] = [];
  const summary = textStyleSummary(segments);
  const common = commonTextStyle(segments);
  if (summary) lines.push(`Look: ${summary}`);
  for (const s of segments) {
    lines.push(`${secs(s.start, s.end)}: ${s.text}`);
    const blocks = s.blocks ?? [];
    if (blocks.length === 1) lines.push(`      ${blockLabel(blocks[0], common)}`);
    else for (const b of blocks) lines.push(`      ${quoteText(b.text)}: ${blockLabel(b, common)}`);
  }
  return lines.join("\n");
}

// ---------- scenes: prompt beats and camera shots ----------

export interface ShotStats {
  count: number;
  min: number;
  max: number;
  avg: number;
}

export function shotStats(shots: Shot[]): ShotStats | null {
  if (!shots.length) return null;
  const d = shots.map((s) => s.end - s.start);
  return { count: shots.length, min: Math.min(...d), max: Math.max(...d), avg: d.reduce((a, b) => a + b, 0) / d.length };
}

/** The SCENES block: the prompt's scenes (beats) with their lengths, and the camera shots between cuts. */
export function formatScenes(prompt: string, shots?: Shot[]): string {
  const lines: string[] = [];
  const beats = parseBeats(stripOnScreen(prompt.trim()).split("\n"));
  if (beats.length) {
    const d = beats.map((b) => b.end - b.start);
    lines.push(
      `Prompt scenes: ${beats.length} · shortest ${s1(Math.min(...d))}s · longest ${s1(Math.max(...d))}s · average ${s1(d.reduce((a, b) => a + b, 0) / d.length)}s`,
    );
    beats.forEach((b, i) => {
      const n = shots?.filter((sh) => Math.min(sh.end, b.end) - Math.max(sh.start, b.start) > 0.2).length;
      lines.push(`  Scene ${i + 1}: ${b.start}-${b.end}s (${s1(b.end - b.start)}s)${n ? ` · ${n} shot${n === 1 ? "" : "s"}` : ""}`);
    });
  }
  const st = shots && shotStats(shots);
  if (st && shots) {
    const total = shots[shots.length - 1].end - shots[0].start;
    lines.push(
      `Camera shots (cuts): ${st.count} · shortest ${s1(st.min)}s · longest ${s1(st.max)}s · average ${s1(st.avg)}s${st.count > 1 ? ` · a cut every ${s1(total / (st.count - 1 || 1))}s` : " · no cuts (one continuous shot)"}`,
    );
    shots.forEach((sh, i) => lines.push(`  Shot ${i + 1}: ${s1(sh.start)}-${s1(sh.end)}s (${s1(sh.end - sh.start)}s)`));
  }
  return lines.length ? lines.join("\n") : "(no scenes found)";
}

// ---------- comment calls-to-action ----------

export type CtaKind = "keyword" | "comment" | "tag";

const KEYWORD_ASK =
  /\b(?:comment|comenta|comente|commente|kommentier\w*|type|escribe|drop|reply|write)\b\s*(?:the\s+word\s+|la\s+palabra\s+|below\s+)?["“”'‘’«]?\s*([\p{L}\p{N}#-]{1,24})/iu;
const GENERIC_WORD = /^(below|down|your|you|a|an|the|if|for|and|to|this|it|me|what|which|on|in|aquí|abajo|si|tu|un|una|el|la)$/i;
const TAG_ASK = /\b(?:tag|etiqueta|menciona|marca)\s+(?:a|an|your|someone|that|this|tu|a\s+tu|a\s+alguien|alguien|un|una)\b/i;
const OPEN_ASK = /\b(?:comment|comenta|let me know|tell me|which one would|reply)\b/i;

function ctaIn(text: string): { word: string | null; kind: CtaKind } | null {
  const m = text.match(KEYWORD_ASK);
  if (m) return GENERIC_WORD.test(m[1]) ? { word: null, kind: "comment" } : { word: m[1], kind: "keyword" };
  if (TAG_ASK.test(text)) return { word: null, kind: "tag" };
  if (OPEN_ASK.test(text)) return { word: null, kind: "comment" };
  return null;
}

/**
 * The ask for comments: a keyword ("Comment \"Handy\" to get yours!" → keyword "Handy"), tagging someone ("Tag a
 * biker friend"), or a plain "comment below". Looks at the on-screen text first, then the description.
 */
export function commentCta(
  segments?: OnScreenSegment[],
  description?: string,
): { word: string | null; kind: CtaKind; where: "on-screen" | "description"; segment?: OnScreenSegment } | null {
  for (const seg of segments ?? []) {
    const c = ctaIn(seg.text);
    if (c) return { ...c, where: "on-screen", segment: seg };
  }
  const c = description ? ctaIn(description) : null;
  return c ? { ...c, where: "description" } : null;
}

const ON_SCREEN_MARK = " On-screen text: ";
const BEAT_RE = /^\s*(\d+(?:\.\d+)?)\s*[-–]\s*(\d+(?:\.\d+)?)\s*s\s*:/;

const AUDIO_MARK = " Audio: ";
const CUTS_MARK = " Cuts: ";

/** Removes on-screen text, audio and cuts previously added to scenes (so re-exporting never doubles them). */
export function stripOnScreen(prompt: string): string {
  return prompt
    .split("\n")
    .map((line) => {
      if (!BEAT_RE.test(line)) return line;
      const cut = [line.indexOf(ON_SCREEN_MARK), line.indexOf(AUDIO_MARK), line.indexOf(CUTS_MARK)].filter((i) => i >= 0);
      return cut.length ? line.slice(0, Math.min(...cut)).trimEnd() : line;
    })
    .join("\n");
}

// ---------- audio ----------

export interface TimedText {
  start: number;
  end: number;
  text: string;
}

/** What can be heard in the video (scripts/audio_analyze.py: PANNs + faster-whisper + librosa). */
export interface AudioAnalysis {
  duration: number;
  noAudio?: boolean;
  language?: string | null;
  voice: TimedText[];
  lyrics: TimedText[];
  music: { segments: [number, number][]; coverage: number; bpm: number | null; beats: number[]; style: string[] } | null;
  effects: { start: number; end: number; label: string; score: number }[];
  /** The song, recognized by Shazam (ShazamIO); null when no song matched, absent when not checked. */
  song?: Song | null;
}

export interface Song {
  title: string;
  artist?: string | null;
  album?: string | null;
  released?: string | null;
  genre?: string | null;
  shazamUrl?: string | null;
  spotifyUrl?: string | null;
  appleMusicUrl?: string | null;
  /** Where in the song the matched part is (seconds), e.g. 41 = the part 0:41 into the song. */
  songTime?: number | null;
}

const mmss = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, "0")}`;

/** "The Fate of Ophelia" by Taylor Swift */
export function songName(song: Song): string {
  return `${quoteText(song.title)}${song.artist ? ` by ${song.artist}` : ""}`;
}

/** "The Fate of Ophelia" by Taylor Swift (The Life of a Showgirl, 2025 · Pop) · part from about 0:41 of the song */
function songDescription(song: Song): string {
  const extra = [[song.album, song.released].filter(Boolean).join(", "), song.genre].filter(Boolean).join(" · ");
  return `${songName(song)}${extra ? ` (${extra})` : ""}${song.songTime != null ? ` · the part from about ${mmss(song.songTime)} of the song` : ""}`;
}

const LANGUAGE_NAME: Record<string, string> = {
  en: "English", es: "Spanish", fr: "French", de: "German", pt: "Portuguese", it: "Italian", ar: "Arabic",
  nl: "Dutch", ru: "Russian", tr: "Turkish", ja: "Japanese", ko: "Korean", zh: "Chinese", hi: "Hindi",
};

const secs = (a: number, b: number) => `${Math.floor(a)}-${Math.max(Math.ceil(b), Math.floor(a) + 1)}s`;
const quoteText = (t: string) => (t.includes('"') ? `'${t}'` : `"${t}"`);

function musicDescription(audio: AudioAnalysis, info?: ReelInfo): string | null {
  const m = audio.music;
  if (!m && !info?.music) return null;
  const parts: string[] = [];
  if (info?.music) parts.push(`${info.music} (${PLATFORM_NAME[info.platform]} sound)`);
  if (m) {
    parts.push(m.segments.map(([a, b]) => secs(a, b)).join(", "));
    if (m.bpm) parts.push(`about ${m.bpm} BPM`);
    if (m.style.length) parts.push(m.style.join(", "));
  } else {
    parts.push("no music detected in the audio");
  }
  return parts.join(" · ");
}

/** The AUDIO block above the prompt: music, voice (transcript), sung lyrics, sound effects. */
export function formatAudioBlock(audio: AudioAnalysis, info?: ReelInfo): string {
  if (audio.noAudio) return "(the video has no sound)";
  const lines: string[] = [];
  const music = musicDescription(audio, info);
  if (audio.song) {
    lines.push(`Song: ${songDescription(audio.song)}`);
    const links = [audio.song.shazamUrl, audio.song.spotifyUrl, audio.song.appleMusicUrl].filter(Boolean);
    if (links.length) lines.push(`Song links: ${links.join("  ")}`);
  } else if (audio.song === null) {
    lines.push("Song: no known song recognized (original sound, voice-over or not in Shazam)");
  }
  lines.push(`Music: ${music ?? "none"}`);
  if (audio.voice.length) {
    const lang = audio.language ? ` (${LANGUAGE_NAME[audio.language] ?? audio.language})` : "";
    lines.push(`Voice${lang}:`);
    for (const v of audio.voice) lines.push(`  ${secs(v.start, v.end)}: ${quoteText(v.text)}`);
  } else {
    lines.push("Voice: none");
  }
  if (audio.lyrics.length) {
    lines.push("Sung lyrics:");
    for (const v of audio.lyrics) lines.push(`  ${secs(v.start, v.end)}: ${quoteText(v.text)}`);
  }
  lines.push(
    `Sound effects: ${audio.effects.length ? audio.effects.map((e) => `${secs(e.start, e.end)} ${e.label.toLowerCase()}`).join(" · ") : "none detected"}`,
  );
  return lines.join("\n");
}

// ---------- adding on-screen text and audio to each scene ----------

type Beat = { idx: number; start: number; end: number };

function parseBeats(lines: string[]): Beat[] {
  return lines
    .map((line, idx) => {
      const m = line.match(BEAT_RE);
      return m ? { idx, start: Number(m[1]), end: Number(m[2]) } : null;
    })
    .filter((b): b is Beat => b !== null && b.end > b.start);
}

/** Scenes a time range shows up in; a range that falls between scenes goes to the nearest one. */
function beatsFor(beats: Beat[], start: number, end: number): Beat[] {
  const hit = beats.filter((b) => Math.min(end, b.end) - Math.max(start, b.start) >= Math.min(0.5, (end - start) / 2));
  if (hit.length) return hit;
  const mid = (start + end) / 2;
  return [beats.reduce((best, b) => (Math.abs((b.start + b.end) / 2 - mid) < Math.abs((best.start + best.end) / 2 - mid) ? b : best))];
}

/**
 * Adds to each scene of the prompt, by time, what is on screen and what can be heard:
 *   0-4s: A worker slides on LED glasses… On-screen text: "Do NOT let a tradesman see this..". Audio: voice "3, 2, 1"; music starts (101 BPM, guitar, rock music).
 */
export function promptWithOnScreen(prompt: string, segments?: OnScreenSegment[], audio?: AudioAnalysis, shots?: Shot[]): string {
  const clean = stripOnScreen(prompt.trim());
  const hasAudio = !!audio && !audio.noAudio && (audio.voice.length || audio.lyrics.length || audio.music || audio.effects.length);
  if (!segments?.length && !hasAudio && !shots?.length) return clean;
  const lines = clean.split("\n");
  const beats = parseBeats(lines);
  if (!beats.length) return clean; // no time codes; the ON-SCREEN TEXT / AUDIO blocks still list everything

  const screen = new Map<number, string[]>();
  const sound = new Map<number, string[]>();
  const add = (map: Map<number, string[]>, idx: number, text: string) => {
    const list = map.get(idx) ?? [];
    if (!list.includes(text)) list.push(text);
    map.set(idx, list);
  };

  // The shared caption look is written once (first caption), then only captions that look different repeat theirs.
  const common = commonTextStyle(segments);
  let commonShown = false;
  for (const seg of segments ?? []) {
    // "Do NOT let a tradesman see this.." (top center, large 90 px, bold Proxima Nova, white, black outline)
    const parts = seg.blocks?.length
      ? seg.blocks.map((bl) => {
          let style = styleLabel(bl.style);
          if (style && style === common) {
            if (commonShown) style = "";
            commonShown = true;
          }
          return `${quoteText(bl.text)} (${[bl.position, `${bl.size} ${bl.px1080} px`, style].filter(Boolean).join(", ")})`;
        })
      : [quoteText(seg.text)];
    for (const b of beatsFor(beats, seg.start, seg.end)) for (const p of parts) add(screen, b.idx, p);
  }

  if (audio && hasAudio) {
    for (const v of audio.voice) for (const b of beatsFor(beats, v.start, v.end)) add(sound, b.idx, `voice ${quoteText(v.text)}`);
    for (const v of audio.lyrics) for (const b of beatsFor(beats, v.start, v.end)) add(sound, b.idx, `sung ${quoteText(v.text)}`);
    for (const e of audio.effects) for (const b of beatsFor(beats, e.start, e.end)) add(sound, b.idx, e.label.toLowerCase());
    const m = audio.music;
    if (m) {
      const detail = [audio.song ? songName(audio.song) : "", m.bpm ? `${m.bpm} BPM` : "", ...m.style.map((s) => s.toLowerCase())].filter(Boolean).join(", ");
      for (const [a, z] of m.segments) {
        const startBeat = beatsFor(beats, a, Math.min(a + 1, z))[0];
        add(sound, startBeat.idx, a < 0.75 ? `music throughout${detail ? ` (${detail})` : ""}` : `music starts${detail ? ` (${detail})` : ""}`);
        if (z < audio.duration - 0.75) add(sound, beatsFor(beats, Math.max(z - 1, a), z)[0].idx, "music stops");
      }
    }
  }

  const cuts = new Map<number, string>();
  for (const b of shots?.length ? beats : []) {
    const inBeat = shots!
      .filter((sh) => Math.min(sh.end, b.end) - Math.max(sh.start, b.start) > 0.2)
      .map((sh) => Math.min(sh.end, b.end) - Math.max(sh.start, b.start));
    if (!inBeat.length) continue;
    cuts.set(
      b.idx,
      inBeat.length === 1
        ? "none (one continuous shot)"
        : `${inBeat.length - 1} (${inBeat.length} shots of ${s1(Math.min(...inBeat))}-${s1(Math.max(...inBeat))}s)`,
    );
  }

  return lines
    .map((line, idx) => {
      const texts = screen.get(idx);
      const sounds = sound.get(idx);
      const cut = cuts.get(idx);
      if (!texts && !sounds && !cut) return line;
      let out = line.trimEnd();
      if (!/[.!?"”']$/.test(out)) out += ".";
      if (texts) out += `${ON_SCREEN_MARK}${texts.join(", ")}.`;
      if (sounds) {
        // Group by kind: voice "a", "b"; sung "c"; whoosh, click; music starts (…)
        const kinds: string[] = [];
        for (const prefix of ["voice ", "sung "]) {
          const said = sounds.filter((s) => s.startsWith(prefix)).map((s) => s.slice(prefix.length));
          if (said.length) kinds.push(`${prefix}${said.join(", ")}`);
        }
        const fx = sounds.filter((s) => !/^(voice |sung |music )/.test(s));
        if (fx.length) kinds.push(fx.join(", "));
        kinds.push(...sounds.filter((s) => s.startsWith("music ")));
        out += `${AUDIO_MARK}${kinds.join("; ")}.`;
      }
      if (cut) out += `${CUTS_MARK}${cut}.`;
      return out;
    })
    .join("\n");
}

/**
 * Full contents of one video's .txt file: details (links), the on-screen text timeline and the audio
 * (when read), then the prompt with each scene's on-screen text and audio added to it.
 */
export function formatPromptFile(prompt: string, info?: ReelInfo, onScreen?: OnScreenSegment[], audio?: AudioAnalysis, shots?: Shot[]): string {
  const parts: string[] = [];
  if (info) parts.push(formatReelHeader(info));
  if (onScreen) parts.push(`ON-SCREEN TEXT:\n${formatOnScreenText(onScreen)}`);
  if (audio) parts.push(`AUDIO:\n${formatAudioBlock(audio, info)}`);
  if (shots) parts.push(`SCENES:\n${formatScenes(prompt, shots)}`);
  const body = promptWithOnScreen(prompt, onScreen, audio, shots);
  if (!parts.length) return `${body}\n`;
  return `${parts.join("\n\n")}\n\nPROMPT:\n${body}\n`;
}

/** ALL_PROMPTS.txt: every video's file, each under a title line. */
export function formatAllPrompts(
  entries: { title: string; prompt: string; info?: ReelInfo; onScreen?: OnScreenSegment[]; audio?: AudioAnalysis; shots?: Shot[] }[],
): string {
  return entries
    .map((e) => `==================== ${e.title} ====================\n\n${formatPromptFile(e.prompt, e.info, e.onScreen, e.audio, e.shots)}`)
    .join("\n\n");
}

/** ALL_PROMPTS.txt → its sections ("==================== title ====================" then that video's file). */
export function splitAllPrompts(raw: string): { title: string; text: string }[] {
  const text = raw.replace(/\r\n?/g, "\n");
  const re = /^={5,} (.+?) ={5,}$/gm;
  const marks = [...text.matchAll(re)];
  return marks.map((m, i) => ({
    title: m[1].trim(),
    text: text.slice(m.index! + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined).trim(),
  }));
}

/**
 * Reads the details block back from a saved .txt (the opposite of formatReelHeader): link, account, numbers,
 * dates and description. Returns undefined when the file has no LINK line (a prompt made from a video file).
 */
export function parseReelHeader(raw: string): ReelInfo | undefined {
  const text = raw.replace(/\r\n?/g, "\n");
  const end = text.search(/\n(ON-SCREEN TEXT|AUDIO|SCENES|PROMPT):\n/);
  const head = end >= 0 ? text.slice(0, end) : text;
  const field = (name: string) => head.match(new RegExp(`^${name}: (.*)$`, "m"))?.[1].trim();
  const url = field("LINK");
  if (!url) return undefined;
  const count = (name: string) => {
    const v = field(name);
    if (!v || v === "n/a") return undefined;
    const n = Number(v.replace(/[,\s]/g, ""));
    return Number.isFinite(n) ? n : undefined;
  };
  const date = (name: string) => (field(name)?.match(/^\d{4}-\d{2}-\d{2}$/) ? field(name) : undefined);
  const account = field("ACCOUNT")?.match(/^@([^\s(]+)(?:\s+\((.*)\))?/);
  const d = head.indexOf("\nDESCRIPTION:\n");
  const description = d >= 0 ? head.slice(d + "\nDESCRIPTION:\n".length).trim() : undefined;
  const lookup = field("ACCOUNT LOOKUP");
  return {
    url,
    platform: detectPlatform(url),
    id: idFromUrl(url),
    account: account?.[1],
    accountName: account?.[2],
    followers: count("FOLLOWERS"),
    postsCount: count("ACCOUNT TOTAL POSTS"),
    latestPostDate: date("ACCOUNT LATEST POST"),
    accountNote: lookup || undefined,
    uploadDate: date("POSTED"),
    duration: count("DURATION") ?? (field("DURATION")?.match(/^(\d+(?:\.\d+)?)s$/) ? Number(field("DURATION")!.slice(0, -1)) : undefined),
    views: count("VIEWS"),
    likes: count("LIKES"),
    comments: count("COMMENTS"),
    shares: count("SHARES"),
    saves: count("SAVES"),
    description: description && description !== "(none)" ? description : description === "(none)" ? "" : undefined,
  };
}

/** Strip a details header (if any) and added on-screen text / audio from a saved .txt; returns the original prompt. */
export function promptFromFile(raw: string): string {
  const text = raw.replace(/\r\n?/g, "\n"); // files saved on Windows may use CRLF
  const i = text.indexOf("\nPROMPT:\n");
  return stripOnScreen((i >= 0 ? text.slice(i + "\nPROMPT:\n".length) : text).trim());
}

const CSV_COLUMNS = [
  "link", "platform", "account", "account_name", "followers", "account_total_posts", "account_latest_post", "posted", "duration_s",
  "views", "likes", "comments", "shares", "saves", "comments_per_1k_likes", "description", "hashtags", "hashtag_count", "on_screen_text",
  "comment_cta", "comment_cta_word", "text_blocks", "text_position", "text_size_px", "text_font", "text_look",
  "shots", "shot_min_s", "shot_max_s", "shot_avg_s",
  "music", "song", "song_artist", "song_part", "song_link", "music_bpm", "music_style", "voice_language", "voice_transcript", "sound_effects", "prompt_file",
] as const;

function csvCell(v: unknown): string {
  const s = v === undefined || v === null ? "" : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** reels.csv: one row per reel, for sorting/filtering in a spreadsheet. */
export function formatReelsCsv(
  rows: { info: ReelInfo; promptFile: string; onScreen?: OnScreenSegment[]; audio?: AudioAnalysis; shots?: Shot[] }[],
): string {
  const lines = [CSV_COLUMNS.join(",")];
  for (const { info, promptFile, onScreen, audio, shots } of rows) {
    const blocks = onScreen?.flatMap((s) => s.blocks ?? []) ?? [];
    const px = blocks.map((b) => b.px1080).sort((a, b) => a - b);
    const cta = onScreen || info.description ? commentCta(onScreen, info.description) : null;
    const st = shots && shotStats(shots);
    lines.push(
      [
        info.url, PLATFORM_NAME[info.platform], info.account, info.accountName, info.followers,
        info.postsCount, info.latestPostDate, info.uploadDate, info.duration !== undefined ? Math.round(info.duration) : undefined,
        info.views, info.likes, info.comments, info.shares, info.saves,
        info.comments !== undefined && info.likes ? Math.round((1000 * info.comments) / info.likes) : undefined,
        info.description,
        hashtags(info.description).join(" "),
        info.description !== undefined ? hashtags(info.description).length : undefined,
        onScreen?.map((s) => s.text).join(" | "),
        cta ? cta.where : onScreen ? "none" : undefined, cta?.word ?? undefined,
        onScreen ? blocks.length : undefined,
        mostCommon(blocks.map((b) => b.position)),
        px.length ? px[Math.floor(px.length / 2)] : undefined,
        mostCommon(blocks.map((b) => [b.style?.weight, b.style?.font].filter(Boolean).join(" ")).filter(Boolean)),
        mostCommon(blocks.map((b) => styleLabel(b.style)).filter(Boolean)),
        st?.count, st && s1(st.min), st && s1(st.max), st && s1(st.avg),
        info.music ?? (audio?.song ? `${audio.song.title}${audio.song.artist ? ` - ${audio.song.artist}` : ""}` : audio?.music ? "music (unnamed)" : audio ? "none" : undefined),
        audio?.song?.title, audio?.song?.artist, audio?.song?.songTime != null ? mmss(audio.song.songTime) : undefined,
        audio?.song?.shazamUrl ?? audio?.song?.spotifyUrl,
        audio?.music?.bpm, audio?.music?.style.join(", "),
        audio?.language, audio?.voice.map((v) => v.text).join(" | "),
        audio?.effects.map((e) => `${Math.floor(e.start)}s ${e.label}`).join(" | "),
        promptFile,
      ].map(csvCell).join(","),
    );
  }
  // BOM so Excel opens accented captions/emoji correctly.
  return "﻿" + lines.join("\r\n") + "\r\n";
}

// ---------- comments vs on-screen text (COMMENTS_VS_TEXT.md) ----------

export interface CommentRow {
  name: string;
  info: ReelInfo;
  onScreen?: OnScreenSegment[];
  shots?: Shot[];
}

interface Features {
  name: string;
  account: string;
  comments: number;
  likes?: number;
  followers?: number;
  /** Comments per 1,000 likes: how much a reel makes people write, independent of its reach. */
  perLikes?: number;
  /** Comments per 10,000 views (Instagram views need your login; TikTok always has them). */
  perViews?: number;
  views?: number;
  perFollowers?: number;
  ctaOnScreen: boolean;
  ctaKind?: CtaKind;
  ctaWord: string | null;
  ctaInDescription: boolean;
  /** Second the on-screen comment ask first appears, and as a share of the video. */
  ctaAt?: number;
  ctaAtPct?: number;
  ctaSeconds?: number;
  ctaPx?: number;
  ctaPosition?: string;
  captions: number;
  words: number;
  textCoveragePct: number;
  hookInFirst2s: boolean;
  question: boolean;
  shots?: number;
}

const median = (xs: number[]) => {
  if (!xs.length) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
const fmt = (n: number | undefined, d = 0) => (n === undefined || Number.isNaN(n) ? "n/a" : n.toLocaleString("en-US", { maximumFractionDigits: d, minimumFractionDigits: d }));

function features(r: CommentRow): Features | null {
  const { info } = r;
  if (info.comments === undefined) return null;
  const segs = r.onScreen ?? [];
  const duration = info.duration ?? (segs.length ? Math.max(...segs.map((s) => s.end)) : 0);
  const onScreenCta = segs.length ? commentCta(segs, undefined) : null;
  const descCta = info.description ? commentCta(undefined, info.description) : null;
  const askSegs = segs.filter((s) => ctaIn(s.text));
  const first = onScreenCta?.segment;
  const askBlock = first?.blocks?.find((b) => ctaIn(b.text)) ?? first?.blocks?.[0];
  const covered = new Set<number>();
  for (const s of segs) for (let t = Math.floor(s.start); t < Math.ceil(s.end); t++) covered.add(t);
  const text = segs.map((s) => s.text).join(" ");
  return {
    name: r.name,
    account: info.account ?? "?",
    comments: info.comments,
    likes: info.likes,
    followers: info.followers,
    perLikes: info.likes ? (1000 * info.comments) / info.likes : undefined,
    perViews: info.views ? (10000 * info.comments) / info.views : undefined,
    views: info.views,
    perFollowers: info.followers ? (1000 * info.comments) / info.followers : undefined,
    ctaOnScreen: !!first,
    ctaKind: onScreenCta?.kind ?? descCta?.kind,
    ctaWord: onScreenCta?.word ?? null,
    ctaInDescription: !!descCta,
    ctaAt: first?.start,
    ctaAtPct: first && duration ? (100 * first.start) / duration : undefined,
    ctaSeconds: askSegs.reduce((a, s) => a + (s.end - s.start), 0) || undefined,
    ctaPx: askBlock?.px1080,
    ctaPosition: askBlock?.position,
    captions: segs.length,
    words: text.split(/\s+/).filter(Boolean).length,
    textCoveragePct: duration ? Math.min(100, (100 * covered.size) / Math.ceil(duration)) : 0,
    hookInFirst2s: segs.some((s) => s.start < 2),
    question: /\?/.test(text),
    shots: r.shots?.length,
  };
}

/** Spearman rank correlation (ties get average ranks). */
function spearman(xs: number[], ys: number[]): number {
  const rank = (v: number[]) => {
    const idx = v.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
    const r = new Array<number>(v.length);
    for (let i = 0; i < idx.length; ) {
      let j = i;
      while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
      for (let k = i; k <= j; k++) r[idx[k][1]] = (i + j) / 2 + 1;
      i = j + 1;
    }
    return r;
  };
  const a = rank(xs);
  const b = rank(ys);
  const ma = a.reduce((s, x) => s + x, 0) / a.length;
  const mb = b.reduce((s, x) => s + x, 0) / b.length;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < a.length; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : NaN;
}

function strength(r: number): string {
  const a = Math.abs(r);
  if (Number.isNaN(r)) return "n/a";
  const word = a >= 0.5 ? "strong" : a >= 0.3 ? "moderate" : a >= 0.1 ? "weak" : "none";
  return word === "none" ? "no link" : `${word} ${r > 0 ? "positive" : "negative"}`;
}

/** Markdown report: per-reel table, CTA vs no CTA, and which text features move with comments. */
export function commentAnalysisReport(rows: CommentRow[]): string {
  const f = rows.map(features).filter((x): x is Features => x !== null);
  const out: string[] = [];
  out.push("# Comments vs on-screen text", "");
  if (f.length < 3) {
    out.push(`Only ${f.length} reel(s) have a comment count; at least 3 are needed for a comparison.`);
    return out.join("\n") + "\n";
  }
  // Comments per 10,000 views is the real rate; without views (Instagram, logged out) likes stand in for reach.
  const useViews = f.filter((x) => x.perViews !== undefined).length >= Math.max(3, Math.ceil(f.length * 0.6));
  const rate = (x: Features): number | undefined => (useViews ? x.perViews : x.perLikes);
  const unit = useViews ? "per 10k views" : "per 1k likes";
  const withLikes = f.filter((x) => rate(x) !== undefined);
  out.push(
    useViews
      ? `${f.length} reels with a comment count, ${withLikes.length} with views. The fair measure is **comments per 10,000 views**: how many viewers wrote something, whatever the reel's reach.`
      : `${f.length} reels with a comment count. Without views (Instagram hides them from logged-out visitors; add instagram-cookies.txt), the measure is **comments per 1,000 likes**: how much a reel makes people write, whatever its reach.`,
    "Raw comment counts mostly follow reach, so they are shown but not used to judge the text.",
    "",
  );

  // ---- CTA vs no CTA ----
  const groups: [string, Features[]][] = [
    ["Comment ask **on screen**", f.filter((x) => x.ctaOnScreen)],
    ["Comment ask **only in the description**", f.filter((x) => !x.ctaOnScreen && x.ctaInDescription)],
    ["**No** comment ask", f.filter((x) => !x.ctaOnScreen && !x.ctaInDescription)],
  ];
  out.push("## Asking for comments", "", `| Group | Reels | Median comments | Median likes | Median comments ${unit} |`, "|---|---|---|---|---|");
  for (const [label, g] of groups) {
    const pl = g.map((x) => rate(x)).filter((x): x is number => x !== undefined);
    out.push(
      `| ${label} | ${g.length} | ${fmt(median(g.map((x) => x.comments)))} | ${fmt(median(g.map((x) => x.likes).filter((x): x is number => x !== undefined)))} | ${fmt(median(pl), 1)} |`,
    );
  }
  const yes = median(groups[0][1].map((x) => rate(x)).filter((x): x is number => x !== undefined));
  const no = median(groups[2][1].map((x) => rate(x)).filter((x): x is number => x !== undefined));
  if (!Number.isNaN(yes) && !Number.isNaN(no) && no > 0) {
    out.push("", `Reels that ask for a comment on screen get **${fmt(yes / no, 1)}×** the comments per ${useViews ? "view" : "like"} of reels that don't ask.`);
  }
  const byKind = ([
    ['Keyword ("Comment X to get it")', "keyword"],
    ["Tag a friend", "tag"],
    ['Plain "comment" / "let me know"', "comment"],
  ] as const)
    .map(([label, kind]) => [label, groups[0][1].filter((x) => x.ctaKind === kind)] as const)
    .filter(([, g]) => g.length);
  if (byKind.length > 1) {
    out.push("", `| On-screen ask type | Reels | Median comments ${unit} |`, "|---|---|---|");
    for (const [label, g] of byKind) out.push(`| ${label} | ${g.length} | ${fmt(median(g.map((x) => rate(x)).filter((x): x is number => x !== undefined)), 1)} |`);
  }
  const words = groups[0][1].filter((x) => x.ctaWord).map((x) => `"${x.ctaWord}"`);
  if (words.length) out.push(`Keywords asked for: ${words.join(", ")} (a keyword reply usually triggers an automatic DM with the link).`);

  // ---- CTA details ----
  const cta = groups[0][1];
  if (cta.length) {
    out.push("", "## How the on-screen ask is shown", "", `| Reel | Ask | Appears at | Shown for | Size | Position | Comments | ${unit} |`, "|---|---|---|---|---|---|---|---|");
    for (const x of [...cta].sort((a, b) => (rate(b) ?? 0) - (rate(a) ?? 0))) {
      out.push(
        `| ${x.name} | ${x.ctaWord ? `keyword "${x.ctaWord}"` : x.ctaKind === "tag" ? "tag a friend" : "comment"} | ${fmt(x.ctaAt)}s (${fmt(x.ctaAtPct)}% in) | ${fmt(x.ctaSeconds)}s | ${x.ctaPx ? `${x.ctaPx} px` : "n/a"} | ${x.ctaPosition ?? "n/a"} | ${fmt(x.comments)} | ${fmt(rate(x), 1)} |`,
      );
    }
  }

  // ---- correlations ----
  const numeric: [string, (x: Features) => number | undefined][] = [
    ["Comment ask on screen (yes = 1)", (x) => (x.ctaOnScreen ? 1 : 0)],
    ["Comment ask anywhere (yes = 1)", (x) => (x.ctaOnScreen || x.ctaInDescription ? 1 : 0)],
    ["How late the on-screen ask appears (% into the video)", (x) => x.ctaAtPct],
    ["Size of the on-screen ask (px)", (x) => x.ctaPx],
    ["Number of captions", (x) => x.captions],
    ["Words on screen", (x) => x.words],
    ["% of the video with text", (x) => x.textCoveragePct],
    ["Text hook in the first 2 s (yes = 1)", (x) => (x.hookInFirst2s ? 1 : 0)],
    ["Question on screen (yes = 1)", (x) => (x.question ? 1 : 0)],
    ["Camera shots (cuts)", (x) => x.shots],
  ];
  out.push(
    "",
    `## What moves with comments ${unit}`,
    "",
    `Spearman rank correlation over ${withLikes.length} reels (-1 to +1; with this few reels, only |r| ≥ 0.4 is worth noticing).`,
    "",
    `| On-screen feature | r (comments ${unit}) | Reading | r (raw comments) |`,
    "|---|---|---|---|",
  );
  for (const [label, get] of numeric) {
    const pts = withLikes.map((x) => [get(x), rate(x)!, x.comments] as const).filter((p): p is readonly [number, number, number] => p[0] !== undefined);
    if (pts.length < 3) continue;
    const r1 = spearman(pts.map((p) => p[0]), pts.map((p) => p[1]));
    const r2 = spearman(pts.map((p) => p[0]), pts.map((p) => p[2]));
    out.push(`| ${label} | ${fmt(r1, 2)} | ${strength(r1)} | ${fmt(r2, 2)} |`);
  }

  // ---- every reel ----
  out.push(
    "",
    "## Every reel",
    "",
    `| Reel | Comments | Views | Likes | ${unit} | Ask on screen | Ask in description | Captions | Words | Text on screen | Hook in 2 s |`,
    "|---|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const x of [...f].sort((a, b) => (rate(b) ?? -1) - (rate(a) ?? -1))) {
    out.push(
      `| ${x.name} | ${fmt(x.comments)} | ${fmt(x.views)} | ${fmt(x.likes)} | ${fmt(rate(x), 1)} | ${x.ctaOnScreen ? (x.ctaWord ? `"${x.ctaWord}"` : x.ctaKind === "tag" ? "tag" : "yes") : "–"} | ${x.ctaInDescription ? "yes" : "–"} | ${x.captions} | ${x.words} | ${fmt(x.textCoveragePct)}% | ${x.hookInFirst2s ? "yes" : "–"} |`,
    );
  }
  out.push(
    "",
    "_Correlation is not cause: product, offer, account size and timing also change comments. Keyword asks inflate",
    "comments on purpose (people comment to receive the link), so a high count there means interest in the offer,",
    "not only engagement with the video._",
  );
  return out.join("\n") + "\n";
}
