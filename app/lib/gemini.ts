"use client";

import {
  ApiError,
  FileState,
  GoogleGenAI,
  MediaResolution,
  createPartFromUri,
  createUserContent,
} from "@google/genai";
import { VIDEO_TO_PROMPT_INSTRUCTION } from "./prompt-template";
import { dailyQuotaInfo, dailyQuotaMessage } from "./quota";

/** Thrown when the model's daily free quota is used up — retrying won't help until it resets. */
export class DailyQuotaError extends Error {
  readonly dailyQuota = true;
  constructor(message: string) {
    super(message);
    this.name = "DailyQuotaError";
  }
}

export function isDailyQuotaError(err: unknown): err is DailyQuotaError {
  return (err as { dailyQuota?: unknown })?.dailyQuota === true;
}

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
  /** Gemini returned a transient error; waiting before the next attempt. */
  | {
      type: "retry";
      status: number;
      attempt: number; // the attempt that will run next
      maxAttempts: number;
      retryAt: number; // epoch ms
    }
  | { type: "done" };

const INLINE_MAX_BYTES = 18 * 1024 * 1024; // 18MB safety threshold for inline base64
const SAMPLING_FPS = 2; // bump from default 1fps so quick cuts and motion aren't undersampled

// Transient Gemini errors: 429 rate limit, 500 internal, 503 overloaded, 504 timeout.
const RETRYABLE_STATUSES = new Set([429, 500, 503, 504]);
const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 3000; // 3s, 6s, 12s, 24s between attempts (~45s worst case)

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

/** Gemini errors arrive as raw JSON in `message`; pull out the human-readable part. */
function innerMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const jsonStart = raw.indexOf("{");
  if (jsonStart >= 0) {
    try {
      const parsed = JSON.parse(raw.slice(jsonStart));
      const msg = parsed?.error?.message;
      if (typeof msg === "string" && msg) return msg;
    } catch {
      // not JSON — fall through
    }
  }
  return raw;
}

function friendlyError(err: unknown, model: string, attempts: number): Error {
  const status = errorStatus(err);
  const tried = attempts > 1 ? ` (tried ${attempts} times)` : "";
  if (status === 503) {
    return new Error(
      `${model} is overloaded right now${tried}. This is on Google's side and usually clears up in a few minutes — try again shortly, or pick another free model in Settings.`,
    );
  }
  if (status === 429) {
    return new Error(
      `Rate limit reached for ${model}${tried}. Free-tier keys have per-minute and daily limits — wait a bit, or pick another model in Settings. Details: ${innerMessage(err)}`,
    );
  }
  if (status === 404) {
    return new Error(`${model} isn't available for your API key. Pick another model in Settings. Details: ${innerMessage(err)}`);
  }
  return new Error(innerMessage(err));
}

async function withRetry<T>(
  fn: () => Promise<T>,
  opts: {
    model: string;
    signal?: AbortSignal;
    onProgress?: (e: ProgressEvent) => void;
    resume: ProgressEvent;
  },
): Promise<T> {
  const { model, signal, onProgress, resume } = opts;
  for (let attempt = 1; ; attempt++) {
    if (signal?.aborted) throw abortError();
    try {
      return await fn();
    } catch (err) {
      if (signal?.aborted || isAbortError(err)) throw abortError();
      const status = errorStatus(err);
      const quota = dailyQuotaInfo(status, err instanceof Error ? err.message : String(err));
      if (quota) throw new DailyQuotaError(dailyQuotaMessage(model, quota));
      if (status === undefined || !RETRYABLE_STATUSES.has(status) || attempt >= MAX_ATTEMPTS) {
        throw friendlyError(err, model, attempt);
      }
      const delay = BASE_DELAY_MS * 2 ** (attempt - 1) + Math.random() * 1000;
      onProgress?.({
        type: "retry",
        status,
        attempt: attempt + 1,
        maxAttempts: MAX_ATTEMPTS,
        retryAt: Date.now() + delay,
      });
      await sleep(delay, signal);
      onProgress?.(resume);
    }
  }
}

function fileToBase64(
  file: File,
  onPercent: (p: number) => void,
  signal?: AbortSignal,
): Promise<string> {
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
    if (f.state === FileState.FAILED) {
      throw new Error("Gemini failed to process the uploaded video.");
    }
    await sleep(2500, signal);
  }
  throw new Error("Timed out waiting for Gemini to process the video.");
}

function extractText(response: { text?: string | null }): string {
  const txt = response.text;
  if (!txt) throw new Error("Gemini returned an empty response.");
  return txt.trim();
}

export async function generatePromptFromVideo(opts: {
  file: File;
  apiKey: string;
  model: string;
  signal?: AbortSignal;
  onProgress?: (e: ProgressEvent) => void;
}): Promise<string> {
  const { file, apiKey, model, signal, onProgress } = opts;
  if (!apiKey) throw new Error("Missing Gemini API key. Open Settings to add one.");

  const ai = new GoogleGenAI({ apiKey });
  const path = uploadPathFor(file);
  onProgress?.({ type: "start", path });
  const config = { mediaResolution: MediaResolution.MEDIA_RESOLUTION_HIGH, abortSignal: signal };

  if (path === "inline") {
    onProgress?.({ type: "step", step: "reading", percent: 0 });
    const base64 = await fileToBase64(
      file,
      (percent) => onProgress?.({ type: "step", step: "reading", percent }),
      signal,
    );
    const generating: ProgressEvent = { type: "step", step: "generating" };
    onProgress?.(generating);
    const result = await withRetry(
      () =>
        ai.models.generateContent({
          model,
          config,
          contents: [
            {
              role: "user",
              parts: [
                {
                  inlineData: { mimeType: file.type || "video/mp4", data: base64 },
                  videoMetadata: { fps: SAMPLING_FPS },
                },
                { text: VIDEO_TO_PROMPT_INSTRUCTION },
              ],
            },
          ],
        }),
      { model, signal, onProgress, resume: generating },
    );
    onProgress?.({ type: "done" });
    return extractText(result);
  }

  const uploading: ProgressEvent = { type: "step", step: "uploading" };
  onProgress?.(uploading);
  const uploaded = await withRetry(
    () =>
      ai.files.upload({
        file,
        config: { mimeType: file.type || "video/mp4", abortSignal: signal },
      }),
    { model, signal, onProgress, resume: uploading },
  );

  onProgress?.({ type: "step", step: "processing", checks: 0 });
  const name = uploaded.name;
  if (!name) throw new Error("Upload returned no file name.");
  const ready = await pollUntilActive(
    ai,
    name,
    (checks) => onProgress?.({ type: "step", step: "processing", checks }),
    signal,
  );
  if (!ready.uri || !ready.mimeType) {
    throw new Error("Uploaded file is missing uri or mimeType.");
  }

  const videoPart = createPartFromUri(ready.uri, ready.mimeType);
  videoPart.videoMetadata = { fps: SAMPLING_FPS };

  const generating: ProgressEvent = { type: "step", step: "generating" };
  onProgress?.(generating);
  const result = await withRetry(
    () =>
      ai.models.generateContent({
        model,
        config,
        contents: createUserContent([videoPart, VIDEO_TO_PROMPT_INSTRUCTION]),
      }),
    { model, signal, onProgress, resume: generating },
  );
  onProgress?.({ type: "done" });
  return extractText(result);
}
