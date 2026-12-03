// Gemini limits and automatic fallback, shared by the web app (app/lib/gemini.ts) and the batch script
// (scripts/batch-prompts.mjs). Keep this file free of imports so Node can load it directly.
//
// What the logs showed, and what this does about it:
//  - 503 "high demand" can last many minutes on one model → retry twice, then switch to the next model.
//  - 429 per-minute limit → wait as long as Gemini says ("retry in 21s"), then retry the same model.
//  - 429 daily free limit → no point waiting hours: switch to the next API key, then the next free model.
//  - A rejected key or a model that isn't available → skip it and keep going.

// ---------- error classification ----------

export interface DailyQuotaInfo {
  /** Requests per day allowed for this model, when Gemini reports it. */
  limit?: number;
  /** Human-readable time until the quota resets, e.g. "7h 36m", when Gemini reports it. */
  resetsIn?: string;
  /** Seconds until the quota resets, when Gemini reports it. */
  resetSeconds?: number;
}

/** Seconds Gemini asks us to wait: "Please retry in 7h36m10.4s" or "retryDelay": "21s". */
export function retrySeconds(rawMessage: string): number | undefined {
  const m = rawMessage.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)s)?/i);
  if (m && (m[1] || m[2] || m[3])) return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  const delay = rawMessage.match(/"?retryDelay"?\s*:\s*"([\d.]+)s"/)?.[1];
  return delay ? Number(delay) : undefined;
}

function humanDuration(seconds: number): string {
  const totalMin = Math.ceil(seconds / 60);
  const h = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return h > 0 ? `${h}h ${String(min).padStart(2, "0")}m` : `${min}m`;
}

/**
 * A 429 can mean "too many requests this minute" (worth retrying after a few seconds)
 * or "daily free quota used up" (retrying is pointless until it resets, often hours later).
 * Returns details when the error text is the daily kind, otherwise null.
 */
export function dailyQuotaInfo(status: number | undefined, rawMessage: string): DailyQuotaInfo | null {
  if (status !== 429) return null;
  if (!/per\s*day|PerDay|daily/i.test(rawMessage)) return null;
  const info: DailyQuotaInfo = {};
  const limit = rawMessage.match(/limit:\s*(\d+)/i)?.[1];
  if (limit) info.limit = Number(limit);
  const seconds = retrySeconds(rawMessage);
  if (seconds !== undefined && seconds > 0) {
    info.resetSeconds = seconds;
    info.resetsIn = humanDuration(seconds);
  }
  return info;
}

export function dailyQuotaMessage(model: string, info: DailyQuotaInfo): string {
  const limit = info.limit ? ` (${info.limit} requests per day on the free tier)` : "";
  const reset = info.resetsIn ? ` It resets in about ${info.resetsIn}.` : " It resets daily.";
  return `Daily free limit reached for ${model}${limit}.${reset}`;
}

/** Gemini errors carry raw JSON in `message`; pull out the human-readable part. */
export function geminiErrorText(rawMessage: string): string {
  const i = rawMessage.indexOf("{");
  if (i >= 0) {
    try {
      const msg = JSON.parse(rawMessage.slice(i))?.error?.message;
      if (typeof msg === "string" && msg) return msg;
    } catch {
      // not JSON
    }
  }
  return rawMessage;
}

export type ErrorKind = "daily" | "rate" | "overload" | "auth" | "model" | "fatal";

export interface ClassifiedError {
  kind: ErrorKind;
  /** How long Gemini asked us to wait (rate limits). */
  retryAfterMs?: number;
  daily?: DailyQuotaInfo;
  /** Short, readable reason. */
  message: string;
}

export function classifyGeminiError(status: number | undefined, rawMessage: string): ClassifiedError {
  const text = geminiErrorText(rawMessage);
  const daily = dailyQuotaInfo(status, rawMessage);
  if (daily) return { kind: "daily", daily, message: `daily free limit reached${daily.resetsIn ? ` (resets in ${daily.resetsIn})` : ""}` };
  if (status === 429) {
    const s = retrySeconds(rawMessage);
    return { kind: "rate", retryAfterMs: s !== undefined ? s * 1000 : undefined, message: "per-minute rate limit" };
  }
  if (status === 500 || status === 502 || status === 503 || status === 504) {
    return { kind: "overload", message: status === 503 ? "overloaded (high demand)" : `server error ${status}` };
  }
  // A dropped connection (Wi-Fi blip, Gemini closing the socket under load) is worth retrying, not fatal.
  if (status === undefined && /fetch failed|ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(text)) {
    return { kind: "overload", message: "network error" };
  }
  if (status === 401 || status === 403 || /API key not valid|API_KEY_INVALID|permission denied|PERMISSION_DENIED/i.test(text)) {
    return { kind: "auth", message: "API key rejected" };
  }
  if (status === 404 || /not found for API version|is not supported|modality is not enabled|no longer available/i.test(text)) {
    return { kind: "model", message: `model not available: ${text.slice(0, 120)}` };
  }
  return { kind: "fatal", message: text };
}

// ---------- models ----------

/** Free-tier models that accept video, tried in this order when "auto-switch" is on. */
export const FREE_FALLBACK_MODELS = ["gemini-4-hydrogen", "gemini-3.8-flash", "gemini-3.5-flash-lite", "gemma-4-31b-it"];

/** Gemma accepts the picture but not the audio track, so it gets a muted copy (no dialogue/music). */
export function needsVideoOnly(model: string): boolean {
  return /^gemma-/i.test(model);
}

export function modelChain(primary: string, autoSwitch: boolean): string[] {
  return autoSwitch ? [primary, ...FREE_FALLBACK_MODELS.filter((m) => m !== primary)] : [primary];
}

// ---------- model × key pool ----------

export interface Attempt {
  model: string;
  keyIndex: number;
  key: string;
}

/** Remembers which model/key pairs hit a limit, so later videos skip them straight away. */
export class ModelKeyPool {
  models: string[];
  keys: string[];
  pairUntil = new Map<string, number>();
  modelUntil = new Map<string, number>();
  keyUntil = new Map<number, number>();
  reasons = new Map<string, string>();
  /** Recent "high demand" errors per model, from every video running at once. */
  private overloads = new Map<string, number[]>();

  constructor(models: string[], keys: string[]) {
    this.models = [...new Set(models.filter(Boolean))];
    this.keys = [...new Set(keys.map((k) => k.trim()).filter(Boolean))];
  }

  label(a: { model: string; keyIndex: number }): string {
    return this.keys.length > 1 ? `${a.model} (key #${a.keyIndex + 1})` : a.model;
  }

  first(now = Date.now()): Attempt | null {
    for (const model of this.models) {
      if ((this.modelUntil.get(model) ?? 0) > now) continue;
      for (let k = 0; k < this.keys.length; k++) {
        if ((this.keyUntil.get(k) ?? 0) > now) continue;
        if ((this.pairUntil.get(`${model}|${k}`) ?? 0) > now) continue;
        return { model, keyIndex: k, key: this.keys[k] };
      }
    }
    return null;
  }

  blockPair(a: Attempt, until: number, reason: string) {
    this.pairUntil.set(`${a.model}|${a.keyIndex}`, until);
    this.reasons.set(this.label(a), reason);
  }

  blockModel(model: string, until: number, reason: string) {
    this.modelUntil.set(model, until);
    this.reasons.set(model, reason);
  }

  /** Records one overload error; returns how many this model had in the last 90 s (across all videos). */
  noteOverload(model: string, now = Date.now()): number {
    const recent = (this.overloads.get(model) ?? []).filter((t) => now - t < 90_000);
    recent.push(now);
    this.overloads.set(model, recent);
    return recent.length;
  }

  blockKey(keyIndex: number, reason: string) {
    this.keyUntil.set(keyIndex, Infinity);
    this.reasons.set(`key #${keyIndex + 1}`, reason);
  }

  /** Why nothing is left, for the final error message. */
  exhaustedMessage(): string {
    const parts = [...this.reasons.entries()].map(([what, why]) => `${what}: ${why}`);
    const soonest = Math.min(
      ...[...this.pairUntil.values(), ...this.modelUntil.values()].filter((t) => Number.isFinite(t) && t > Date.now()),
    );
    const wait = Number.isFinite(soonest) ? ` The first one frees up in about ${humanDuration((soonest - Date.now()) / 1000)}.` : "";
    return `All models${this.keys.length > 1 ? " and API keys" : ""} hit their limits — ${parts.join("; ")}.${wait}`;
  }
}

/** Thrown when every model/key pair is exhausted. */
export class AllLimitsReachedError extends Error {
  readonly allLimits = true;
}

export function isAllLimitsError(err: unknown): boolean {
  return (err as { allLimits?: unknown })?.allLimits === true;
}

export type FallbackEvent =
  | { type: "retry"; model: string; status: number; reason: string; attempt: number; maxAttempts: number; retryAt: number }
  | { type: "switch"; from: string; to: string; reason: string };

/**
 * Runs `run` on the best available model/key, retrying and switching as the error kind requires.
 * `sleep` must reject when the user stops the run.
 */
export async function runWithFallback<T>(opts: {
  pool: ModelKeyPool;
  run: (a: Attempt) => Promise<T>;
  getStatus: (err: unknown) => number | undefined;
  isAbort: (err: unknown) => boolean;
  sleep: (ms: number) => Promise<void>;
  onEvent?: (e: FallbackEvent) => void;
}): Promise<{ value: T; attempt: Attempt }> {
  const { pool, run, getStatus, isAbort, sleep, onEvent } = opts;
  const MAX_RATE_RETRIES = 4;
  const MAX_OVERLOAD_RETRIES = 2;
  let current: Attempt | null = null;
  let lastReason = "";
  let rateTries = 0;
  let overloadTries = 0;

  for (;;) {
    const next = pool.first();
    if (!next) throw new AllLimitsReachedError(pool.exhaustedMessage());
    if (current && (current.model !== next.model || current.keyIndex !== next.keyIndex)) {
      onEvent?.({ type: "switch", from: pool.label(current), to: pool.label(next), reason: lastReason });
      rateTries = 0;
      overloadTries = 0;
    }
    current = next;
    try {
      return { value: await run(next), attempt: next };
    } catch (err) {
      if (isAbort(err)) throw err;
      const status = getStatus(err);
      const c = classifyGeminiError(status, err instanceof Error ? err.message : String(err));
      lastReason = `${pool.label(next)} ${c.message}`;
      const now = Date.now();
      switch (c.kind) {
        case "daily":
          pool.blockPair(next, now + (c.daily?.resetSeconds ?? 24 * 3600) * 1000, c.message);
          continue;
        case "rate": {
          if (rateTries < MAX_RATE_RETRIES) {
            rateTries++;
            const wait = Math.min(Math.max(c.retryAfterMs ?? 5000 * 2 ** (rateTries - 1), 2000), 65_000) + Math.random() * 1000;
            onEvent?.({ type: "retry", model: pool.label(next), status: 429, reason: c.message, attempt: rateTries + 1, maxAttempts: MAX_RATE_RETRIES + 1, retryAt: now + wait });
            await sleep(wait);
            continue;
          }
          pool.blockPair(next, now + 2 * 60_000, "rate-limited");
          continue;
        }
        case "overload": {
          // Several videos run at once: when they keep hitting "high demand" on the same model, move every one of
          // them to the next model for a few minutes instead of each sitting through its own retries.
          if (status !== undefined && pool.noteOverload(next.model, now) >= 3) {
            pool.blockModel(next.model, now + 5 * 60_000, "overloaded (high demand)");
            continue;
          }
          if (overloadTries < MAX_OVERLOAD_RETRIES) {
            overloadTries++;
            const wait = 3000 * 2 ** (overloadTries - 1) + Math.random() * 1000;
            onEvent?.({ type: "retry", model: pool.label(next), status: status ?? 503, reason: c.message, attempt: overloadTries + 1, maxAttempts: MAX_OVERLOAD_RETRIES + 1, retryAt: now + wait });
            await sleep(wait);
            continue;
          }
          pool.blockModel(next.model, now + 10 * 60_000, "overloaded");
          continue;
        }
        case "auth":
          pool.blockKey(next.keyIndex, "rejected (check the key)");
          continue;
        case "model":
          pool.blockModel(next.model, Infinity, "not available for this key");
          continue;
        default:
          throw new Error(`${pool.label(next)}: ${c.message}`);
      }
    }
  }
}
