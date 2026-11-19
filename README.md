# Video to Prompt

> Reverse-engineer any video into a production-ready prompt for Veo, Sora, Seedance, Kling, Runway, and any AI video generator.

Drop in a reference clip — a saved TikTok, an old shot of yours, a movie scene — and get back a structured, time-coded prompt that captures the action, camera moves, dialogue, and look. Powered by Google Gemini.

The whole pipeline runs in your browser. Your video goes directly from your laptop to Google with your own API key; nothing else is in the path.

**Live demo:** <https://v2p-demo.vmoli.com>

## Why

Video models like Veo 3, Sora 2, and Seedance 2.0 are getting good fast. The bottleneck has shifted — the hard part is no longer the rendering, it's writing a prompt that actually describes a scene the way a director would. If you can break a 12-second clip into four beats with the right camera language and the dialogue intact, you can recreate or remix anything you've seen. This tool does that work for you.

## Features

- Drag-and-drop upload, MP4 / MOV / WebM / AVI / WMV / 3GP / MKV, up to 2 GB
- Bring-your-own [Gemini API key](https://aistudio.google.com/apikey), stored only in your browser's `localStorage` — no account, no signup, no server
- Time-coded shot list output (`0–3s: …`, `3–7s: …`) so you can see exactly how the model perceives each beat
- Dialogue captured verbatim inside the matching beat, never paraphrased, never split across two lines
- Defaults to `gemini-4-hydrogen` (free tier); switch to Flash / Flash-Lite, or to paid Pro / Gemini 4 Carbon models
- One-click handoff to [Seegen.ai](https://seegen.ai) to actually render the video, or copy the prompt anywhere

## Adding reels and keeping your work

- **Paste anywhere:** copy a TikTok/Instagram link and press Ctrl+V anywhere on the page (or paste a list in
  *Reel links*). **Drop anywhere:** video files, or a reel link dragged from another tab.
- **Browser button** (`extension/` folder): an *Add to Video to Prompt* button on every TikTok/Instagram reel,
  a toolbar button, and a right-click option on reel links. Install it in Chrome, Edge or Brave:
  `chrome://extensions` → turn on *Developer mode* → *Load unpacked* → choose the `extension` folder. Links are
  added to the open app without reloading it (a running batch keeps going); if the app isn't open, it's opened in
  a background tab. No-install alternative: the bookmark button in the app's *Browser button* dialog, or open
  `http://localhost:3000/?add=<reel link>`.
- **Saved session:** the queue, results, reel details, on-screen text and the videos themselves are saved in the
  browser (IndexedDB). Reloading, closing the tab or restarting the PC loses nothing; videos that were mid-run come
  back as *Stopped* and continue with *Generate*. *Clear* removes everything.

## TikTok & Instagram links (free, with yt-dlp)

Paste TikTok / Instagram reel links (one or many) in the **Paste links** tab. Each reel is downloaded on your
computer with [yt-dlp](https://github.com/yt-dlp/yt-dlp) — free, no account — and its prompt `.txt` starts with
the link and the reel's public details: account, posted date, duration, views, likes, comments, shares, saves
and description. **Reel stats (.csv)** exports the same details as a spreadsheet.

- Needs Python with yt-dlp: `python -m pip install -U "yt-dlp[default,curl-cffi]"` (the `curl-cffi` extra is
  required for TikTok), and ffmpeg for Instagram (video and audio come separately).
- Only works when the app runs locally (`pnpm dev`): browsers can't download from TikTok/Instagram, so the app's
  `/api/reel` route runs yt-dlp. It only answers requests from `localhost`.
- Instagram account stats — **followers** and the account's **latest post date** — come from
  [instaloader](https://github.com/instaloader/instaloader): `python -m pip install -U instaloader`. Looked up once
  per account; if Instagram rate-limits the lookup, the reel is still processed and the lines say `n/a`.
- What's public without logging in: TikTok gives views, likes, comments, shares and saves; Instagram gives likes,
  comments, followers and the latest post date. Not available: TikTok followers, Instagram views/shares, and an
  account's total post count or first post date (that would mean paging through the whole feed). Optionally set
  `YTDLP_COOKIES_FROM_BROWSER=chrome` in `.env.local` to let yt-dlp use your browser's login for reels Instagram
  hides from logged-out visitors.

## On-screen text (free, offline)

Captions, hooks and CTAs burned into the video are read with [RapidOCR](https://github.com/RapidAI/RapidOCR) on
your computer and added to each `.txt` as timed lines, plus an `on_screen_text` column in `reels.csv`:

```
ON-SCREEN TEXT:
0-4s: Do NOT let a tradesman see this..
12-14s: Comment "Handy" to get yours!
```

Tools: Python with `python -m pip install -U rapidocr onnxruntime`, and ffmpeg. It samples 1 frame per second,
skips frames that didn't change, and runs **at the same time as Gemini**, so it adds no waiting. In the app it needs
`pnpm dev` (local); in the script turn it off with `--no-ocr`.

## Speed

- 2 videos are processed at once (script: `--parallel N`, up to 4).
- Account stats and on-screen text run alongside Gemini instead of before it.
- Per-minute limits wait exactly as long as Gemini asks; overloaded models are left after 2 tries.

## Limits, backup keys and auto-switch

Free Gemini models have per-minute and per-day limits. The app and the batch script handle them automatically:

| What happens | What it does |
|---|---|
| 503 "high demand" | retries twice, then moves to the next model |
| 429 per-minute limit | waits as long as Gemini asks ("retry in 21s"), then retries |
| 429 daily free limit | moves to your **next API key**, then (with auto-switch) the **next free model** |
| key rejected / model unavailable | skips it and continues |
| everything exhausted | pauses with the time the first limit resets; re-run to continue |

- **Several keys:** in Settings, one per line; for the script, `GEMINI_API_KEYS=key1,key2` in `.env.local`.
  Limits are per Google Cloud project, so keys from the same project share one quota. Check Google's API terms
  before pooling free-tier projects to raise limits; a paid key as backup is the straightforward way.
- **Auto-switch** (on by default; `--no-switch` in the script): `gemini-4-hydrogen → gemini-3.8-flash →
  gemini-3.5-flash-lite → gemma-4-31b-it`. Gemma 4 runs on the same key with a much larger free daily quota, but
  it refuses audio, so it gets a muted copy (made locally with ffmpeg): its prompts describe the picture only — no
  dialogue or music. Each prompt card (and the script log) says which model wrote it.

## Batch script

```bash
pnpm batch "path/to/video-folder"            # every video in a folder
pnpm batch "path/to/links.txt"               # TikTok / Instagram links, one per line
pnpm batch --enrich "path/to/prompts-folder" # add reel details to prompts of <account>_<shortcode> Instagram files
```

Writes one `.txt` per video, `ALL_PROMPTS.txt` and `reels.csv`; re-running skips finished items. Put
`GEMINI_API_KEY=...` (or `GEMINI_API_KEYS=key1,key2`) in `.env.local`; `--model <id>` picks the first model,
`--no-switch` stays on it, `--parallel N` sets how many videos run at once, `--no-ocr` skips on-screen text.
`--enrich` also adds on-screen text when the original video sits next to the prompts folder.

## Always on (Windows, no window)

`scripts/server.ps1` runs the production server hidden in the background, bound to this computer only
(`127.0.0.1:3000`), and rebuilds automatically when the code changed. Logs go to `logs/`.

```powershell
powershell -ExecutionPolicy Bypass -File scripts\server.ps1 open      # start if needed + open the browser
powershell -ExecutionPolicy Bypass -File scripts\server.ps1 stop      # also: start, restart, status
```

Shortcuts (they call `scripts/launch-hidden.vbs`, which starts PowerShell with no window): *Video to Prompt* and
*Stop Video to Prompt* on the desktop, and *Video to Prompt (background)* in the Startup folder
(`shell:startup`) so it starts when you sign in. Delete that Startup shortcut to stop it starting automatically.
For development, use `pnpm dev` on another port, or stop the background server first.

## Run locally

```bash
git clone https://github.com/imooooc/video-to-prompt.git
cd video-to-prompt
pnpm install
pnpm dev
```

Open <http://localhost:3000>, click the gear icon, paste your Gemini API key, drop a video.

## How it works

A few engineering choices that materially affect output quality:

1. **2 FPS sampling.** Gemini's video API defaults to 1 frame per second, which silently swallows quick-cut montages — whole shots can disappear between sample points. We bump to 2 FPS via `Part.videoMetadata.fps`, doubling token cost in exchange for shot-boundary recall.
2. **`MEDIA_RESOLUTION_HIGH`.** Each sampled frame gets roughly twice the visual tokens of the default tier, which is the difference between "a person in a courtroom" and "a stern judge in a curly wig slamming a gavel."
3. **Structured system prompt.** The model is instructed to emit integer-second time codes (no decimal artifacts of the sampling rate), aim for 3–6 beats total with sub-second inserts merged into neighbors, and place every spoken line verbatim in double quotes inside the matching beat. The full prompt is in [`app/lib/prompt-template.ts`](./app/lib/prompt-template.ts).
4. **Two upload paths.** Videos under 18 MB are sent inline as base64 in a single round trip. Larger videos go through Gemini's [Files API](https://ai.google.dev/gemini-api/docs/files) — uploaded, polled until the file enters the `ACTIVE` state, then referenced by URI.

## Stack

- [Next.js](https://nextjs.org/) (App Router) and React
- TypeScript, Tailwind CSS
- [`@google/genai`](https://www.npmjs.com/package/@google/genai)

The build is fully static. `pnpm build` produces a deployable bundle for Vercel, Cloudflare Pages, Netlify, GitHub Pages, or any static host.

## Roadmap

- Examples gallery — sample clips you can try without uploading anything
- Per-target prompt presets (Seedance, Veo, and Sora each respond to slightly different phrasing)
- Localized UI (zh, ja, ko)
- Browser extension build
- Embeddable widget for video editors

Issues and pull requests welcome — particularly around prompt-template tuning. If you find a clip that produces a poor prompt, open an issue with the file and we'll iterate on the template.

## License

MIT, see [LICENSE](./LICENSE).
