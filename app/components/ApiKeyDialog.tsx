"use client";

import { useEffect, useRef, useState } from "react";
import { ExternalLink, X } from "lucide-react";
import { SUPPORTED_MODELS, parseApiKeys } from "../lib/storage";
import { FREE_FALLBACK_MODELS } from "../lib/quota";

type Props = {
  open: boolean;
  initialApiKeys: string[];
  initialModel: string;
  initialAutoSwitch: boolean;
  onClose: () => void;
  onSave: (apiKeys: string[], model: string, autoSwitch: boolean) => void;
};

export function ApiKeyDialog({ open, initialApiKeys, initialModel, initialAutoSwitch, onClose, onSave }: Props) {
  const [keysText, setKeysText] = useState(initialApiKeys.join("\n"));
  const [model, setModel] = useState(initialModel);
  const [autoSwitch, setAutoSwitch] = useState(initialAutoSwitch);
  const [showKey, setShowKey] = useState(false);
  const dialogRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open) {
      setKeysText(initialApiKeys.join("\n"));
      setModel(initialModel);
      setAutoSwitch(initialAutoSwitch);
    }
  }, [open, initialApiKeys, initialModel, initialAutoSwitch]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  if (!open) return null;
  const keyCount = parseApiKeys(keysText).length;
  const fallbackNames = FREE_FALLBACK_MODELS.filter((m) => m !== model);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={dialogRef} className="max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-2xl border border-[var(--border)] bg-[var(--muted)] p-6 shadow-xl">
        <div className="mb-5 flex items-start justify-between">
          <div>
            <h2 className="text-lg font-semibold">Settings</h2>
            <p className="mt-1 text-sm text-[var(--muted-foreground)]">Your API keys are stored locally in your browser only.</p>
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

        <div className="space-y-4">
          <div>
            <div className="mb-1.5 flex items-baseline justify-between">
              <label htmlFor="api-key" className="text-sm font-medium">
                Gemini API keys <span className="font-normal text-[var(--muted-foreground)]">— one per line</span>
              </label>
              <button
                type="button"
                onClick={() => setShowKey((v) => !v)}
                className="rounded px-2 py-0.5 text-xs text-[var(--muted-foreground)] transition hover:text-[var(--foreground)]"
              >
                {showKey ? "Hide" : "Show"}
              </button>
            </div>
            <textarea
              id="api-key"
              value={keysText}
              onChange={(e) => setKeysText(e.target.value)}
              placeholder={"AIza...  (main key)\nAIza...  (backup key, optional)"}
              rows={3}
              autoComplete="off"
              spellCheck={false}
              style={showKey ? undefined : ({ WebkitTextSecurity: "disc" } as React.CSSProperties)}
              className="w-full resize-y rounded-lg border border-[var(--border)] bg-black/40 px-3 py-2 font-mono text-sm outline-none transition focus:border-[var(--accent)]"
            />
            <p className="mt-1 text-xs text-[var(--muted-foreground)]">
              {keyCount > 1
                ? `${keyCount} keys. When one hits its limit, the next key is used. Keys from the same Google project share one quota, so only keys from different projects add capacity.`
                : "Add more keys (one per line) to continue on the next key when one hits its limit."}
            </p>
            <a
              href="https://aistudio.google.com/apikey"
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex items-center gap-1 text-xs text-[var(--muted-foreground)] transition hover:text-[var(--accent)]"
            >
              Get a free Gemini API key from Google AI Studio
              <ExternalLink size={12} />
            </a>
          </div>

          <div>
            <label htmlFor="model" className="mb-1.5 block text-sm font-medium">
              Model
            </label>
            <select
              id="model"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              className="w-full rounded-lg border border-[var(--border)] bg-black/40 px-3 py-2 text-sm outline-none transition focus:border-[var(--accent)]"
            >
              {SUPPORTED_MODELS.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-[var(--border)] bg-black/20 p-3">
            <input
              type="checkbox"
              checked={autoSwitch}
              onChange={(e) => setAutoSwitch(e.target.checked)}
              className="mt-0.5 accent-[var(--accent)]"
            />
            <span className="text-sm">
              <span className="font-medium">Auto-switch to other free models</span>
              <span className="mt-0.5 block text-xs text-[var(--muted-foreground)]">
                When the model is overloaded or out of free quota on every key, continue with {fallbackNames.join(" → ")}.
                Gemma gets the picture only (no dialogue or music) and needs the app running locally.
              </span>
            </span>
          </label>
        </div>

        <div className="mt-6 flex justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg px-4 py-2 text-sm font-medium text-[var(--muted-foreground)] transition hover:bg-white/5 hover:text-[var(--foreground)]"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onSave(parseApiKeys(keysText), model, autoSwitch)}
            className="rounded-lg bg-[var(--accent)] px-4 py-2 text-sm font-medium text-white transition hover:opacity-90"
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
