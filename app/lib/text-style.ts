// Font, weight, color and outline of on-screen captions: an AI vision model reads the numbered caption crops
// that scripts/ocr_video.py stacks into one image (fontSheet). Shared by the app and the batch script, so it
// only has type imports.

import type { OnScreenSegment, TextStyle } from "./reel-format";

/**
 * Models tried in order. Flash-Lite answers in a few seconds and keeps Hydrogen's small daily quota for
 * prompts; Gemma has a large free quota and reads images too.
 */
export const TEXT_STYLE_MODELS = ["gemini-3.5-flash-lite", "gemma-4-31b-it", "gemini-3.8-flash", "gemini-4-hydrogen"];

export const TEXT_STYLE_INSTRUCTION = `The image shows numbered crops (1, 2, 3...) of text overlaid on a short social media video.
For each number, describe the typography of the overlaid text (ignore emoji). Reply with only a JSON array, one object per number:
[{"n": 1,
  "font": "the closest well-known font name (a platform's built-in caption font or a common font), or null if unsure",
  "category": "sans-serif | serif | script | handwritten | display | monospace",
  "weight": "light | regular | semibold | bold | black",
  "color": "letter fill color as a plain color name",
  "outline": "outline/stroke color name, or null",
  "shadow": "drop-shadow color name, or null",
  "background": "box or highlight behind the text, e.g. \\"white rounded box\\", or null"}]`;

const clean = (v: unknown): string | null => {
  if (typeof v !== "string") return null;
  const s = v.trim();
  return !s || /^(null|none|n\/a|unknown.*)$/i.test(s) ? null : s;
};

/** Parses the model's reply (tolerates ```json fences and extra text) into styles by crop number. */
export function parseTextStyles(raw: string): Map<number, TextStyle> {
  const out = new Map<number, TextStyle>();
  const m = raw.match(/\[[\s\S]*\]/);
  if (!m) return out;
  let arr: unknown;
  try {
    arr = JSON.parse(m[0]);
  } catch {
    return out;
  }
  if (!Array.isArray(arr)) return out;
  for (const o of arr as Record<string, unknown>[]) {
    const n = Number(o?.n);
    if (!Number.isInteger(n)) continue;
    const st: TextStyle = {
      font: clean(o.font) ?? undefined,
      category: clean(o.category)?.toLowerCase() ?? undefined,
      weight: clean(o.weight)?.toLowerCase() ?? undefined,
      color: clean(o.color)?.toLowerCase() ?? undefined,
      outline: clean(o.outline)?.toLowerCase() ?? null,
      shadow: clean(o.shadow)?.toLowerCase() ?? null,
      background: clean(o.background)?.toLowerCase() ?? null,
    };
    out.set(n, st);
  }
  return out;
}

/** Copies the styles onto the caption blocks that were on the crop sheet. */
export function applyTextStyles(segments: OnScreenSegment[], styles: Map<number, TextStyle>): OnScreenSegment[] {
  if (!styles.size) return segments;
  return segments.map((s) => ({
    ...s,
    blocks: s.blocks?.map((b) => (b.sheet && styles.has(b.sheet) ? { ...b, style: styles.get(b.sheet) } : b)),
  }));
}

/** Blocks without a crop on the sheet (very short text, or past the 8-crop limit) take the look of the nearest one. */
export function fillMissingStyles(segments: OnScreenSegment[]): OnScreenSegment[] {
  const styled = segments.flatMap((s) => (s.blocks ?? []).filter((b) => b.style));
  if (!styled.length) return segments;
  return segments.map((s) => ({
    ...s,
    blocks: s.blocks?.map((b) => {
      if (b.style) return b;
      const near = styled.reduce((best, x) =>
        Math.abs(x.box[1] - b.box[1]) + Math.abs(x.px1080 - b.px1080) / 100 < Math.abs(best.box[1] - b.box[1]) + Math.abs(best.px1080 - b.px1080) / 100 ? x : best,
      );
      return { ...b, style: near.style };
    }),
  }));
}
