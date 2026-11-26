// Server-side only: long-running Python workers (scripts/*.py --serve) that keep their models loaded between
// videos, so OCR doesn't reload RapidOCR (~2 s) and audio doesn't reload PyTorch/PANNs/Whisper (~10 s) every time.
// A pool runs up to `size` workers; extra requests wait their turn (which also keeps CPU-heavy work from
// overloading the machine). Idle workers exit after a while to give their memory back.
// Node built-ins only, so the batch script can load it directly.

import { spawn, type ChildProcess } from "node:child_process";

interface Job {
  id: number;
  payload: Record<string, unknown>;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
  timer?: ReturnType<typeof setTimeout>;
}

interface Worker {
  proc: ChildProcess;
  ready: boolean;
  job: Job | null;
  buf: string;
  stderr: string;
  idle?: ReturnType<typeof setTimeout>;
}

export interface PoolOptions {
  name: string;
  /** Command and arguments that start one worker (it must print {"ready":true} or {"fatal":...} first). */
  command: () => { cmd: string; args: string[]; env?: Record<string, string> };
  size: number;
  /** Per-video limit. */
  timeoutMs: number;
  /** A worker with nothing to do exits after this long. */
  idleMs: number;
}

const abortError = () => Object.assign(new Error("Stopped"), { name: "AbortError" });

export class PyWorkerPool {
  private workers: Worker[] = [];
  private queue: Job[] = [];
  private nextId = 1;
  private fatal: string | null = null;
  private startFailures = 0;

  private opts: PoolOptions;

  constructor(opts: PoolOptions) {
    this.opts = opts; // (no parameter property: Node's type stripping doesn't support them)
  }

  /** How many requests are running or waiting. */
  get load(): number {
    return this.queue.length + this.workers.filter((w) => w.job).length;
  }

  run<T>(payload: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    if (signal?.aborted) return Promise.reject(abortError());
    return new Promise<T>((resolve, reject) => {
      const job: Job = { id: this.nextId++, payload, resolve: resolve as (v: unknown) => void, reject, signal };
      job.onAbort = () => this.abort(job);
      signal?.addEventListener("abort", job.onAbort, { once: true });
      this.queue.push(job);
      this.dispatch();
    });
  }

  private finish(job: Job, err: Error | null, value?: unknown) {
    clearTimeout(job.timer);
    if (job.onAbort) job.signal?.removeEventListener("abort", job.onAbort);
    if (err) job.reject(err);
    else job.resolve(value);
  }

  private abort(job: Job) {
    const qi = this.queue.indexOf(job);
    if (qi >= 0) {
      this.queue.splice(qi, 1);
      this.finish(job, abortError());
      return;
    }
    // Running: the only way to stop the Python work is to stop that worker (a new one starts when needed).
    const w = this.workers.find((x) => x.job === job);
    if (w) {
      w.job = null;
      this.finish(job, abortError());
      this.kill(w);
    }
  }

  private dispatch() {
    while (this.queue.length) {
      let w = this.workers.find((x) => x.ready && !x.job);
      if (!w) {
        // Start another worker if allowed (a starting one will pick up work once ready).
        const starting = this.workers.filter((x) => !x.ready).length;
        if (this.workers.length < this.opts.size && starting < this.queue.length) this.spawn();
        return;
      }
      this.assign(w, this.queue.shift()!);
    }
  }

  private assign(w: Worker, job: Job) {
    clearTimeout(w.idle);
    w.job = job;
    job.timer = setTimeout(() => {
      if (w.job !== job) return;
      w.job = null;
      this.finish(job, new Error(`${this.opts.name} took longer than ${Math.round(this.opts.timeoutMs / 1000)} s and was stopped.`));
      this.kill(w);
    }, this.opts.timeoutMs);
    w.proc.stdin?.write(JSON.stringify({ id: job.id, ...job.payload }) + "\n");
  }

  private spawn() {
    const { cmd, args, env } = this.opts.command();
    const proc = spawn(cmd, args, { windowsHide: true, env: { ...process.env, PYTHONIOENCODING: "utf-8", ...env } });
    const w: Worker = { proc, ready: false, job: null, buf: "", stderr: "" };
    this.workers.push(w);
    proc.stdout?.setEncoding("utf8").on("data", (d: string) => {
      w.buf += d;
      let i;
      while ((i = w.buf.indexOf("\n")) >= 0) {
        const line = w.buf.slice(0, i).trim();
        w.buf = w.buf.slice(i + 1);
        if (line) this.onLine(w, line);
      }
    });
    proc.stderr?.setEncoding("utf8").on("data", (d: string) => (w.stderr = (w.stderr + d).slice(-3000)));
    proc.on("error", (e) => this.onExit(w, e.message));
    proc.on("close", (code) => this.onExit(w, code === 0 ? null : `exited with code ${code}`));
  }

  private onLine(w: Worker, line: string) {
    let msg: { ready?: boolean; fatal?: string; id?: number; result?: unknown; error?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not ours
    }
    if (msg.ready) {
      w.ready = true;
      this.fatal = null;
      this.startFailures = 0;
      this.dispatch();
      this.idleLater(w);
      return;
    }
    if (msg.fatal) {
      this.fatal = msg.fatal;
      return; // the process exits next; onExit fails the waiting requests with this message
    }
    const job = w.job;
    if (!job || msg.id !== job.id) return;
    w.job = null;
    if (msg.error) this.finish(job, new Error(msg.error));
    else this.finish(job, null, msg.result);
    this.dispatch();
    this.idleLater(w);
  }

  private idleLater(w: Worker) {
    clearTimeout(w.idle);
    if (w.job) return;
    w.idle = setTimeout(() => {
      if (!w.job) this.kill(w);
    }, this.opts.idleMs);
    w.idle.unref?.(); // an idle worker must not keep the batch script alive
  }

  private kill(w: Worker) {
    clearTimeout(w.idle);
    try {
      w.proc.stdin?.end();
      w.proc.kill();
    } catch {
      // already gone
    }
  }

  private onExit(w: Worker, problem: string | null) {
    const i = this.workers.indexOf(w);
    if (i < 0) return;
    this.workers.splice(i, 1);
    clearTimeout(w.idle);
    const why = this.fatal ?? `${this.opts.name} stopped unexpectedly${problem ? ` (${problem})` : ""}: ${w.stderr.trim().split(/\r?\n/).pop() ?? ""}`;
    if (w.job) {
      const job = w.job;
      w.job = null;
      this.finish(job, new Error(why));
    }
    if (!w.ready) this.startFailures++;
    if (!w.ready && (this.fatal || this.startFailures >= 2)) {
      this.startFailures = 0;
      // The tool can't start at all: fail everything waiting instead of retrying forever.
      for (const job of this.queue.splice(0)) this.finish(job, new Error(why));
      return;
    }
    this.dispatch();
  }

  /** Stops every worker (e.g. when the batch script ends). */
  close() {
    for (const w of [...this.workers]) this.kill(w);
  }
}

/** One pool per name for the whole server process (survives Next.js dev reloads). */
export function sharedPool(opts: PoolOptions): PyWorkerPool {
  const g = globalThis as typeof globalThis & { __v2pPools?: Map<string, PyWorkerPool> };
  g.__v2pPools ??= new Map();
  let pool = g.__v2pPools.get(opts.name);
  if (!pool) {
    pool = new PyWorkerPool(opts);
    g.__v2pPools.set(opts.name, pool);
  }
  return pool;
}

/** Number from an environment variable, or the fallback. */
export function envInt(name: string, fallback: number, min = 1, max = 64): number {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v >= min ? Math.min(max, Math.floor(v)) : fallback;
}

/** Stops every worker of every pool (the batch script calls this when it's done, so it can exit). */
export function closeAllPools() {
  const g = globalThis as typeof globalThis & { __v2pPools?: Map<string, PyWorkerPool> };
  for (const pool of g.__v2pPools?.values() ?? []) pool.close();
}
