"use client";

// Calls to the app's local routes (they run yt-dlp, instaloader, RapidOCR, PySceneDetect and the audio tools on
// this computer). Shared by the work queue and the History tab.

import { describeTextStyles, isAbortError } from "./gemini";
import { detectPlatform, idFromUrl, type AudioAnalysis, type ListedReel, type OnScreenSegment, type ReelInfo, type Shot } from "./reel-format";
import { applyTextStyles, fillMissingStyles } from "./text-style";

/**
 * fetch() to this app's own server, surviving the server being briefly away (restarted after an update, or a
 * connection dropped during a long request): on a network error it waits until the server answers again (up to
 * about 2 minutes) and retries, twice at most. A stopped run (aborted signal) is never retried.
 */
async function localFetch(input: string, init: RequestInit & { signal?: AbortSignal }): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fetch(input, init);
    } catch (err) {
      if (init.signal?.aborted || isAbortError(err) || attempt >= 2) {
        if (!init.signal?.aborted && !isAbortError(err)) {
          throw new Error("The app's local server didn't answer (it may have been restarting). Click Update again to retry.");
        }
        throw err;
      }
      const until = Date.now() + 120_000;
      for (;;) {
        await new Promise((r) => setTimeout(r, 2000));
        if (init.signal?.aborted) throw err;
        try {
          if ((await fetch("/", { method: "HEAD", cache: "no-store" })).ok) break;
        } catch {
          // still away
        }
        if (Date.now() > until) break;
      }
    }
  }
}

/**
 * Every reel of an Instagram account, with views / likes / comment counts, via the local /api/account-reels route.
 * `onReels` gets each batch as it arrives (12 per Instagram request). Resolves with the total, or throws.
 */
export async function listAccountReels(account: string, onReels: (reels: ListedReel[]) => void, signal?: AbortSignal): Promise<number> {
  const res = await fetch("/api/account-reels", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ account }),
    signal,
  });
  if (!res.ok || !res.body) {
    const d = await res.json().catch(() => null);
    throw new Error(d?.error ?? `Couldn't list the account's reels (HTTP ${res.status}).`);
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  let count = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    const batch: ListedReel[] = [];
    for (const line of lines) {
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      if (msg.reel) batch.push(msg.reel);
      else if (msg.error) {
        if (batch.length) onReels(batch);
        throw new Error(count + batch.length ? `${msg.error} (stopped after ${count + batch.length} reels)` : msg.error);
      } else if (typeof msg.done === "number") {
        if (batch.length) onReels(batch);
        return msg.done;
      }
    }
    if (batch.length) {
      count += batch.length;
      onReels(batch);
    }
  }
  return count;
}

/** Followers / latest post / total posts for an Instagram account, via the local /api/profile route. */
export async function fetchAccountStats(
  username: string,
  signal: AbortSignal,
): Promise<{ followers?: number; postsCount?: number; latestPostDate?: string }> {
  const res = await localFetch("/api/profile", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username }),
    signal,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Account lookup failed (HTTP ${res.status}).`);
  return body;
}

export function safeFileName(s: string): string {
  return s.replace(/[<>:"/\\|?*\x00-\x1f]+/g, "_").replace(/\s+/g, "_").slice(0, 120);
}

export function decodeReelInfo(header: string | null): ReelInfo | undefined {
  if (!header) return undefined;
  try {
    const bytes = Uint8Array.from(atob(header), (c) => c.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes)) as ReelInfo;
  } catch {
    return undefined;
  }
}

/** Voice, music and sound effects via the local /api/audio route (PANNs + faster-whisper + librosa, offline). */
export async function readAudio(file: File, signal: AbortSignal): Promise<AudioAnalysis> {
  const res = await localFetch("/api/audio", { method: "POST", body: file, signal });
  const body = await res.json().catch(() => ({}));
  if (res.status === 404 || res.status === 405) throw new Error("needs the app running on your computer");
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  return body as AudioAnalysis;
}

/**
 * On-screen text (with placement and size) and camera cuts via the local /api/ocr route (RapidOCR +
 * PySceneDetect, offline), then the captions' font/color from a small Gemini image request (best effort).
 */
export async function readOnScreen(
  file: File,
  keys: string[],
  signal: AbortSignal,
): Promise<{ segments: OnScreenSegment[]; shots?: Shot[] }> {
  const res = await localFetch("/api/ocr", { method: "POST", body: file, signal });
  const body = await res.json().catch(() => ({}));
  if (res.status === 404 || res.status === 405) throw new Error("needs the app running on your computer (pnpm dev)");
  if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
  let segments: OnScreenSegment[] = body.segments ?? [];
  if (body.fontSheet) {
    try {
      segments = fillMissingStyles(applyTextStyles(segments, await describeTextStyles(body.fontSheet, keys, signal)));
    } catch (e) {
      if (signal.aborted || isAbortError(e)) throw e; // otherwise keep the text without its font
    }
  }
  return { segments, shots: body.shots ?? undefined };
}

/** Downloads a TikTok / Instagram reel through the app's local /api/reel route (yt-dlp). */
export async function fetchReel(url: string, signal: AbortSignal): Promise<{ file: File; info?: ReelInfo }> {
  const res = await localFetch("/api/reel", {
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

/** The same video without audio (for Gemma), made by ffmpeg through the local /api/video-only route. */
export async function muteVideo(file: File, signal: AbortSignal): Promise<File> {
  const res = await localFetch("/api/video-only", { method: "POST", body: file, signal });
  if (!res.ok) {
    const msg = (await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`;
    // status 404 → treated as "model not available here", so the fallback skips Gemma and moves on.
    throw Object.assign(new Error(`picture-only copy unavailable (${msg}); this model is not supported here`), { status: 404 });
  }
  return new File([await res.blob()], file.name.replace(/(\.[^.]+)?$/, "_noaudio.mp4"), { type: "video/mp4" });
}

/** A reel's current details without downloading it (local /api/reel-info route). */
export async function fetchReelDetails(url: string, signal: AbortSignal): Promise<ReelInfo> {
  const res = await localFetch("/api/reel-info", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url }),
    signal,
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `Reel lookup failed (HTTP ${res.status}).`);
  return body as ReelInfo;
}
