"use client";

import {
  ApiError,
  FileState,
  GoogleGenAI,
  MediaResolution,
  createPartFromUri,
  type Part,
} from "@google/genai";
import { VIDEO_TO_PROMPT_INSTRUCTION } from "./prompt-template";
import { ModelKeyPool, needsVideoOnly, runWithFallback, type Attempt } from "./quota";
import type { TextStyle } from "./reel-format";
import { TEXT_STYLE_INSTRUCTION, TEXT_STYLE_MODELS, parseTextStyles } from "./text-style";

export { ModelKeyPool, isAllLimitsError, modelChain } from "./quota";

/** How a video is sent: small files go inline in one request, large ones through the Files API. */
export type UploadPath = "inline" | "upload";

/** The steps a video goes through, in order, for each path. */
export type Step = "reading" | "uploading" | "processing" | "generating";
export const STEPS_BY_PATH: Record<UploadPath, Step[]> = {
  inline: ["reading", "generating"],
  upload: ["uploading", "processing", "generating"],
};

export type ProgressEvent =
  | { type: "start"; path: UploadPath }
  /** Entering a step. `percent` is set while reading the file from disk. */
  | { type: "step"; step: Step; percent?: number; checks?: number }
  /** Gemini returned a transient error; waiting before the next attempt on the same model. */
  | {
      type: "retry";
      status: number;
      attempt: number; // the attempt that will run next
      maxAttempts: number;
      retryAt: number; // epoch ms
      model?: string;
      reason?: string;
    }
  /** Moved to another model or API key because the previous one hit a limit. */
  | { type: "switch"; from: string; to: string; reason: string }
  | { type: "done" };

const INLINE_MAX_BYTES = 18 * 1024 * 1024; // 18MB safety threshold for inline base64
const SAMPLING_FPS = 2; // bump from default 1fps so quick cuts and motion aren't undersampled

export function uploadPathFor(file: File): UploadPath {
  return file.size <= INLINE_MAX_BYTES ? "inline" : "upload";
}

export function isAbortError(err: unknown): boolean {
  return err instanceof DOMException
    ? err.name === "AbortError"
    : (err as { name?: string })?.name === "AbortError";
}

function abortError(): DOMException {
  return new DOMException("Stopped", "AbortError");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function errorStatus(err: unknown): number | undefined {
  if (err instanceof ApiError) return err.status;
  const s = (err as { status?: unknown })?.status;
  return typeof s === "number" ? s : undefined;
}

function fileToBase64(file: File, onPercent: (p: number) => void, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const onAbort = () => reader.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    reader.onprogress = (e) => {
      if (e.lengthComputable) onPercent(Math.round((e.loaded / e.total) * 100));
    };
    reader.onload = () => {
      signal?.removeEventListener("abort", onAbort);
      const result = reader.result as string;
      const idx = result.indexOf(",");
      resolve(idx >= 0 ? result.slice(idx + 1) : result);
    };
    reader.onabort = () => reject(abortError());
    reader.onerror = () => reject(reader.error ?? new Error("File read failed"));
    reader.readAsDataURL(file);
  });
}

async function pollUntilActive(
  ai: GoogleGenAI,
  name: string,
  onCheck: (checks: number) => void,
  signal?: AbortSignal,
  timeoutMs = 5 * 60 * 1000,
) {
  const start = Date.now();
  let checks = 0;
  while (Date.now() - start < timeoutMs) {
    const f = await ai.files.get({ name, config: { abortSignal: signal } });
    onCheck(++checks);
    if (f.state === FileState.ACTIVE) return f;
    if (f.state === FileState.FAILED) throw new Error("Gemini failed to process the uploaded video.");
    await sleep(2500, signal);
  }
  throw new Error("Timed out waiting for Gemini to process the video.");
}

function extractText(response: { text?: string | null }): string {
  const txt = response.text;
  if (!txt) throw new Error("Gemini returned an empty response.");
  return txt.trim();
}

/**
 * Writes the prompt for one video. Uses the pool's best model/key and moves on to the next
 * key or free model when one hits its limit. Returns the prompt and the model that wrote it.
 */
export async function generatePromptFromVideo(opts: {
  file: File;
  pool: ModelKeyPool;
  signal?: AbortSignal;
  onProgress?: (e: ProgressEvent) => void;
  /** A copy of the video without audio, for models that refuse audio (Gemma). Omit to skip those models. */
  getVideoOnly?: () => Promise<File>;
}): Promise<{ text: string; model: string; videoOnly: boolean }> {
  const { file, pool, signal, onProgress, getVideoOnly } = opts;
  if (!pool.keys.length) throw new Error("Missing Gemini API key. Open Settings to add one.");
  if (!getVideoOnly) for (const m of pool.models) if (needsVideoOnly(m)) pool.blockModel(m, Infinity, "needs the app running locally");

  const path = uploadPathFor(file);
  onProgress?.({ type: "start", path });

  // Inline: read the file once, reuse it for every model/key. Upload: one upload per key (files belong to a project).
  let fullBase64: string | null = null;
  let mutedBase64: string | null = null;
  let mutedFile: File | null = null;
  const uploads = new Map<string, Part>();

  if (path === "inline") {
    onProgress?.({ type: "step", step: "reading", percent: 0 });
    fullBase64 = await fileToBase64(file, (percent) => onProgress?.({ type: "step", step: "reading", percent }), signal);
  }

  const videoPartFor = async (a: Attempt, ai: GoogleGenAI): Promise<Part> => {
    const muted = needsVideoOnly(a.model);
    if (muted && !mutedFile) mutedFile = await getVideoOnly!();
    const src = muted ? mutedFile! : file;
    if (path === "inline") {
      if (muted && !mutedBase64) mutedBase64 = await fileToBase64(src, () => {}, signal);
      const data = muted ? mutedBase64! : fullBase64!;
      return { inlineData: { mimeType: src.type || "video/mp4", data }, videoMetadata: { fps: SAMPLING_FPS } };
    }
    const cacheKey = `${a.keyIndex}|${muted}`;
    const cached = uploads.get(cacheKey);
    if (cached) return cached;
    onProgress?.({ type: "step", step: "uploading" });
    const uploaded = await ai.files.upload({ file: src, config: { mimeType: src.type || "video/mp4", abortSignal: signal } });
    if (!uploaded.name) throw new Error("Upload returned no file name.");
    onProgress?.({ type: "step", step: "processing", checks: 0 });
    const ready = await pollUntilActive(ai, uploaded.name, (checks) => onProgress?.({ type: "step", step: "processing", checks }), signal);
    if (!ready.uri || !ready.mimeType) throw new Error("Uploaded file is missing uri or mimeType.");
    const part = createPartFromUri(ready.uri, ready.mimeType);
    part.videoMetadata = { fps: SAMPLING_FPS };
    uploads.set(cacheKey, part);
    return part;
  };

  const { value: text, attempt } = await runWithFallback({
    pool,
    getStatus: errorStatus,
    isAbort: (e) => !!signal?.aborted || isAbortError(e),
    sleep: (ms) => sleep(ms, signal),
    onEvent: (e) =>
      onProgress?.(
        e.type === "retry"
          ? { type: "retry", status: e.status, attempt: e.attempt, maxAttempts: e.maxAttempts, retryAt: e.retryAt, model: e.model, reason: e.reason }
          : e,
      ),
    run: async (a) => {
      const ai = new GoogleGenAI({ apiKey: a.key });
      const videoPart = await videoPartFor(a, ai);
      onProgress?.({ type: "step", step: "generating" });
      const result = await ai.models.generateContent({
        model: a.model,
        config: { mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH, abortSignal: signal },
        contents: [{ role: "user", parts: [videoPart, { text: VIDEO_TO_PROMPT_INSTRUCTION }] }],
      });
      return extractText(result);
    },
  });
  onProgress?.({ type: "done" });
  return { text, model: attempt.model, videoOnly: needsVideoOnly(attempt.model) };
}

/**
 * Font, weight, color and outline of the captions, read by a vision model from the numbered crop sheet that
 * /api/ocr returns. Its own small model chain (Flash-Lite first), so it doesn't use up the prompt model's quota.
 */
export async function describeTextStyles(sheetBase64: string, keys: string[], signal?: AbortSignal): Promise<Map<number, TextStyle>> {
  const pool = new ModelKeyPool(TEXT_STYLE_MODELS, keys);
  const { value } = await runWithFallback({
    pool,
    getStatus: errorStatus,
    isAbort: (e) => !!signal?.aborted || isAbortError(e),
    sleep: (ms) => sleep(ms, signal),
    onEvent: () => {},
    run: async (a) => {
      const ai = new GoogleGenAI({ apiKey: a.key });
      const result = await ai.models.generateContent({
        model: a.model,
        config: { abortSignal: signal },
        contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/jpeg", data: sheetBase64 } }, { text: TEXT_STYLE_INSTRUCTION }] }],
      });
      const styles = parseTextStyles(result.text ?? "");
      if (!styles.size) throw new Error("No font description in the reply.");
      return styles;
    },
  });
  return value;
}
