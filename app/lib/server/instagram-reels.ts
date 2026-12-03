// Server-side only: every reel of an Instagram account with its views, likes and comment count, via
// scripts/ig_reels_list.py (gallery-dl, 12 reels per request, paced for Instagram). Reels are handed over as each
// page arrives, so processing can start while the rest of the list is still loading.
// Used by scripts/batch-prompts.mjs (--account) and app/api/account-reels/route.ts. Node built-ins only.

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { instagramCookiesFile } from "./ytdlp.ts";
import type { ListedReel } from "../reel-format";

export { accountFromInput } from "../reel-format.ts";
export type { ListedReel };

/**
 * Lists the account's reels, calling onReel for each as it arrives. Resolves with the total, or rejects with a
 * readable message (reels already handed over stay valid).
 */
export function listAccountReels(
  username: string,
  onReel: (r: ListedReel) => void,
  opts: { limit?: number; projectRoot?: string; signal?: AbortSignal } = {},
): Promise<number> {
  const cookies = instagramCookiesFile();
  if (!cookies) {
    return Promise.reject(new Error("Listing a whole account needs your Instagram login: save instagram-cookies.txt in the project folder."));
  }
  const script = path.join(opts.projectRoot ?? process.env.V2P_ROOT ?? process.cwd(), "scripts", "ig_reels_list.py");
  if (!fs.existsSync(script)) return Promise.reject(new Error(`Missing ${script}`));
  const args = [script, username, "--cookies", cookies, ...(opts.limit ? ["--limit", String(opts.limit)] : [])];
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.V2P_PYTHON || "python", args, {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
    });
    let buf = "";
    let stderr = "";
    let total: number | null = null;
    let error: string | null = null;
    let count = 0;
    const kill = () => child.kill();
    opts.signal?.addEventListener("abort", kill, { once: true });
    child.stdout.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.reel) {
            count++;
            onReel(msg.reel as ListedReel);
          } else if (typeof msg.done === "number") total = msg.done;
          else if (msg.error) error = String(msg.error);
        } catch {
          // not ours
        }
      }
    });
    child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-2000)));
    child.on("error", (e) => reject(new Error(`Couldn't start Python for the reel list: ${e.message}`)));
    child.on("close", () => {
      opts.signal?.removeEventListener("abort", kill);
      if (opts.signal?.aborted) return reject(Object.assign(new Error("Stopped"), { name: "AbortError" }));
      if (total !== null) return resolve(total);
      reject(new Error(error ?? `The reel list stopped after ${count} reels: ${stderr.trim().split(/\r?\n/).pop() ?? "unknown error"}`));
    });
  });
}
