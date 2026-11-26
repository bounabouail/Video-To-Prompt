// Server-side only: caps how many requests of one kind run at once, and how close together they start.
// Used so that processing many videos in parallel doesn't flood Instagram (which flags accounts that look
// automated) or TikTok. Node built-ins only.

class Limiter {
  private active = 0;
  private waiting: (() => void)[] = [];
  private lastStart = 0;
  private max: number;
  private gapMs: number;

  constructor(max: number, gapMs: number) {
    this.max = max;
    this.gapMs = gapMs;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    // Space out the starts (the slot is already held, so others queue behind).
    const wait = this.lastStart + this.gapMs - Date.now();
    this.lastStart = Math.max(Date.now(), this.lastStart + this.gapMs);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }
}

const num = (name: string, fallback: number) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

/** One limiter per site for the whole process (survives Next.js dev reloads). */
export function siteLimiter(site: "instagram" | "tiktok" | "other"): Limiter {
  const g = globalThis as typeof globalThis & { __v2pLimiters?: Map<string, Limiter> };
  g.__v2pLimiters ??= new Map();
  let l = g.__v2pLimiters.get(site);
  if (!l) {
    l =
      site === "instagram"
        ? new Limiter(num("V2P_INSTAGRAM_PARALLEL", 2), num("V2P_INSTAGRAM_GAP_MS", 1500))
        : new Limiter(num("V2P_TIKTOK_PARALLEL", 4), num("V2P_TIKTOK_GAP_MS", 300));
    g.__v2pLimiters.set(site, l);
  }
  return l;
}

export function siteOf(url: string): "instagram" | "tiktok" | "other" {
  return /instagram\.com/i.test(url) ? "instagram" : /tiktok\.com/i.test(url) ? "tiktok" : "other";
}
