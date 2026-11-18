// Shared by the web app (app/lib/gemini.ts) and the batch script (scripts/batch-prompts.mjs).
// Keep this file free of imports so Node can load it directly.

export interface DailyQuotaInfo {
  /** Requests per day allowed for this model, when Gemini reports it. */
  limit?: number;
  /** Human-readable time until the quota resets, e.g. "7h 36m", when Gemini reports it. */
  resetsIn?: string;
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

  // Gemini says e.g. "Please retry in 7h36m10.43s." or a retryDelay of "27370s".
  const m = rawMessage.match(/retry in\s+(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?/i);
  let seconds: number | undefined;
  if (m && (m[1] || m[2] || m[3])) {
    seconds = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
  } else {
    const delay = rawMessage.match(/"retryDelay"\s*:\s*"([\d.]+)s"/)?.[1];
    if (delay) seconds = Number(delay);
  }
  if (seconds !== undefined && seconds > 0) {
    const totalMin = Math.ceil(seconds / 60);
    const h = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    info.resetsIn = h > 0 ? `${h}h ${String(min).padStart(2, "0")}m` : `${min}m`;
  }
  return info;
}

export function dailyQuotaMessage(model: string, info: DailyQuotaInfo): string {
  const limit = info.limit ? ` (${info.limit} requests per day on the free tier)` : "";
  const reset = info.resetsIn ? ` It resets in about ${info.resetsIn}.` : " It resets daily.";
  return `Daily free limit reached for ${model}${limit}.${reset} Each model has its own daily limit, so you can switch to another free model and continue.`;
}
