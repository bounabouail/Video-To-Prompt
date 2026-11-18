const KEY_API_KEY = "v2p:gemini_api_key"; // one key per line (older versions stored a single key)
const KEY_MODEL = "v2p:gemini_model";
const KEY_AUTO_SWITCH = "v2p:auto_switch";

// Default to a model on the Gemini API free tier that accepts video input.
export const DEFAULT_MODEL = "gemini-4-hydrogen";

// Gemini 2.5 / 2.0 models are no longer available to new API users.
export const SUPPORTED_MODELS = [
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen — free (recommended)" },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash — free" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite — free (fastest, lower quality)" },
  { id: "gemma-4-31b-it", label: "Gemma 4 31B — free, large daily quota, picture only (no audio)" },
  { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview — paid key required" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon — paid key required (strongest)" },
] as const;

function isSupportedModel(id: string | null): id is string {
  return !!id && SUPPORTED_MODELS.some((m) => m.id === id);
}

function get(key: string): string | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function set(key: string, value: string | null): void {
  try {
    if (typeof window === "undefined") return;
    if (value) window.localStorage.setItem(key, value);
    else window.localStorage.removeItem(key);
  } catch {
    // storage blocked (private mode) — settings just won't persist
  }
}

/** Split pasted keys (one per line, or separated by commas/spaces) into a clean, de-duplicated list. */
export function parseApiKeys(text: string): string[] {
  return [...new Set(text.split(/[\s,;]+/).map((k) => k.trim()).filter(Boolean))];
}

export function loadApiKeys(): string[] {
  return parseApiKeys(get(KEY_API_KEY) ?? "");
}

export function saveApiKeys(keys: string[]): void {
  set(KEY_API_KEY, keys.join("\n"));
}

export function loadModel(): string {
  // A model saved by an older version (e.g. gemini-2.5-pro) may have been retired — fall back.
  const saved = get(KEY_MODEL);
  return isSupportedModel(saved) ? saved : DEFAULT_MODEL;
}

export function saveModel(model: string): void {
  set(KEY_MODEL, model);
}

/** Switch to the next free model when the chosen one is overloaded or out of free quota (default on). */
export function loadAutoSwitch(): boolean {
  return get(KEY_AUTO_SWITCH) !== "off";
}

export function saveAutoSwitch(on: boolean): void {
  set(KEY_AUTO_SWITCH, on ? "on" : "off");
}
