"use client";

import { useEffect, useRef, useState } from "react";
import { Bookmark, Check, Copy, Puzzle, X } from "lucide-react";

/**
 * How to add reels from TikTok / Instagram in one click: the browser extension (a button on reel pages,
 * the toolbar and the right-click menu) or a bookmarklet (no install).
 */
export function BrowserButtonDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const bookmarkRef = useRef<HTMLAnchorElement>(null);
  const [copied, setCopied] = useState(false);
  const [origin, setOrigin] = useState("http://localhost:3000");

  useEffect(() => {
    setOrigin(window.location.origin);
  }, []);

  const bookmarklet = `javascript:(()=>{window.open('${origin}/?add='+encodeURIComponent(location.href),'video-to-prompt')})()`;

  // React refuses javascript: URLs in JSX, so the bookmarklet's link is set directly on the element.
  useEffect(() => {
    if (open) bookmarkRef.current?.setAttribute("href", bookmarklet);
  }, [open, bookmarklet]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;

  const copyPath = async () => {
    await navigator.clipboard.writeText("chrome://extensions");
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={(e) => e.target === e.currentTarget && onClose()}
    >
      <div
        className="max-h-[90dvh] w-full max-w-lg overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--muted)] p-6 shadow-xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="bb-title"
      >
        <div className="mb-4 flex items-start justify-between gap-4">
          <div>
            <h2 id="bb-title" className="text-lg font-semibold">Add reels straight from TikTok and Instagram</h2>
            <p className="mt-1 text-sm text-[var(--muted-foreground)]">
              While you scroll, one click sends the reel you&apos;re watching to this app. It joins the queue, and runs
              right away if a batch is going.
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[var(--muted-foreground)] transition hover:bg-white/5 hover:text-[var(--foreground)]"
            aria-label="Close"
          >
            <X size={18} />
          </button>
        </div>

        <section className="rounded-xl border border-[var(--border)] bg-black/20 p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Puzzle size={15} className="text-[var(--accent)]" /> Browser extension (recommended)
          </h3>
          <p className="mt-1 text-xs text-[var(--muted-foreground)]">
            Adds an <strong className="text-[var(--foreground)]">Add to Video to Prompt</strong> button on every reel, a
            toolbar button, and a right-click option on reel links in feeds and profiles. Chrome, Edge and Brave.
          </p>
          <ol className="mt-3 list-decimal space-y-1.5 pl-5 text-sm">
            <li>
              Open{" "}
              <button type="button" onClick={copyPath} className="inline-flex items-center gap-1 rounded bg-black/40 px-1.5 py-0.5 font-mono text-xs hover:bg-black/60">
                chrome://extensions {copied ? <Check size={11} className="text-[var(--success)]" /> : <Copy size={11} />}
              </button>{" "}
              in a new tab (Edge: edge://extensions).
            </li>
            <li>Turn on <strong>Developer mode</strong>.</li>
            <li>
              Click <strong>Load unpacked</strong> and choose the <span className="font-mono text-xs">extension</span> folder
              inside the Video to Prompt project folder.
            </li>
            <li>Pin it from the puzzle-piece menu so the button stays in the toolbar.</li>
          </ol>
          <p className="mt-3 text-xs text-[var(--muted-foreground)]">
            Keep this app running (the desktop shortcut starts it). If it isn&apos;t open, the button opens it for you.
          </p>
        </section>

        <section className="mt-3 rounded-xl border border-[var(--border)] bg-black/20 p-4">
          <h3 className="flex items-center gap-2 text-sm font-semibold">
            <Bookmark size={15} className="text-[var(--accent)]" /> Bookmark button (no install)
          </h3>
          <p className="mt-1 text-xs text-[var(--muted-foreground)]">
            Drag this button to your bookmarks bar, then click it while a reel is open.
          </p>
          <a
            ref={bookmarkRef}
            onClick={(e) => e.preventDefault()}
            draggable
            className="mt-3 inline-flex cursor-grab items-center gap-1.5 rounded-lg bg-[var(--accent)] px-3 py-2 text-sm font-semibold text-white active:cursor-grabbing"
            title="Drag me to your bookmarks bar"
          >
            + Add reel to V2P
          </a>
          <p className="mt-2 text-xs text-[var(--muted-foreground)]">
            It opens this app in a tab with the reel added. Opening that tab reloads the app, so prefer the extension
            while a batch is running.
          </p>
        </section>
      </div>
    </div>
  );
}
