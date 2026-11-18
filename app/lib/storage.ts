const KEY_API_KEY = "v2p:gemini_api_key";
const KEY_MODEL = "v2p:gemini_model";

// Default to a model on the Gemini API free tier that accepts video input.
export const DEFAULT_MODEL = "gemini-4-hydrogen";

// Gemini 2.5 / 2.0 models are no longer available to new API users.
export const SUPPORTED_MODELS = [
  { id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen — free (recommended)" },
  { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash — free" },
  { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite — free (fastest, lower quality)" },
  { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro Preview — paid key required" },
  { id: "gemini-4-carbon", label: "Gemini 4 Carbon — paid key required (strongest)" },
] as const;

function isSupportedModel(id: string | null): id is string {
  return !!id && SUPPORTED_MODELS.some((m) => m.id === id);
}

export function loadApiKey(): string {
  if (typeof window === "undefined") return "";
  return window.localStorage.getItem(KEY_API_KEY) ?? "";
}

export function saveApiKey(key: string): void {
  if (typeof window === "undefined") return;
  if (key) window.localStorage.setItem(KEY_API_KEY, key);
  else window.localStorage.removeItem(KEY_API_KEY);
}

export function loadModel(): string {
  if (typeof window === "undefined") return DEFAULT_MODEL;
  // A model saved by an older version (e.g. gemini-2.5-pro) may have been retired — fall back.
  const saved = window.localStorage.getItem(KEY_MODEL);
  return isSupportedModel(saved) ? saved : DEFAULT_MODEL;
}

export function saveModel(model: string): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(KEY_MODEL, model);
}
