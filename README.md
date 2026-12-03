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
  comments, followers and the latest post date.

### Instagram views (with your login)

Instagram only shows a reel's **views** to logged-in visitors. To get them, give the app your Instagram login as
a `cookies.txt` file:

1. In Chrome/Edge, install the open-source extension **Get cookies.txt LOCALLY**.
2. Open <https://www.instagram.com> while signed in (a spare account is safer: Instagram can limit accounts that
   look automated).
3. Click the extension → **Export** (current site only) and save the file as `instagram-cookies.txt` in this
   project folder (or set `INSTAGRAM_COOKIES_FILE=C:\path\to\file.txt` in `.env.local`).

That's all: yt-dlp then reads views (Instagram's play count, through the small plugin in `scripts/ytdlp-plugins`)
and instaloader sends the same session with account lookups, which stops most "refused" lookups. (An account's
total post count still isn't available: Instagram answers that logged-in query with an anti-automation check.) `pnpm batch --enrich`
refetches views once for reels that don't have them, and `COMMENTS_VS_TEXT.md` switches to comments per 1,000
views. The file is your session: keep it private (it's in `.gitignore`); signing out of Instagram in that browser
makes it stop working, so export it again then. (Chrome/Edge/Brave cookies can't be read directly on Windows,
which is why the file is needed.)

## On-screen text, its look, and the cuts (free)

Captions, hooks and CTAs burned into the video are read with [RapidOCR](https://github.com/RapidAI/RapidOCR) on
your computer and added to each `.txt` with **where they sit, how big they are and their font**:

```
ON-SCREEN TEXT:
Look: mostly top center · text 90-117 px tall on a 1080-px-wide frame (median 108 px) · bold Proxima Nova (sans-serif), white, black outline
0-4s: Do NOT let a tradesman see this..
      top center · large, 90 px · 2 lines
12-13s: Comment "Handy" to get yours!
      top center · extra large, 108 px · 2 lines
```

- **Placement and size** come from each caption's detected text box: top/middle/bottom × left/center/right, and
  the line height in px on a 1080-px-wide frame (≈ the font size to recreate it), plus small/medium/large.
- **Font, weight, color, outline, shadow and background box**: the caption crops are stacked into one small image
  and described by Gemini (Flash-Lite first, then Gemma, so it barely touches your prompt quota). A font name is
  the closest well-known match, not a guaranteed identification.
- **Scenes and cuts**: [PySceneDetect](https://github.com/Breakthrough/PySceneDetect) finds every camera cut. The
  `SCENES:` block lists the prompt's scenes with their length (shortest / longest / average) and how many shots
  each has, then every shot with its start, end and length; each prompt scene also gets ` Cuts: …`.
- `reels.csv` gains `text_position`, `text_size_px`, `text_font`, `text_look`, `comment_cta`, `comment_cta_word`,
  `shots`, `shot_min_s`, `shot_max_s`, `shot_avg_s` and `comments_per_1k_likes`.

Tools: Python with `python -m pip install -U rapidocr onnxruntime scenedetect`, and ffmpeg. It samples 1 frame
per second, skips frames that didn't change, and runs **at the same time as Gemini**. In the app it needs the app
running locally; in the script turn it off with `--no-ocr`.

### Comments vs on-screen text

With reel details (links or `--enrich`), the batch writes `COMMENTS_VS_TEXT.md`: comments per 1,000 likes for
reels that ask for a comment on screen, only in the description, or not at all; how each on-screen ask is shown
(when it appears, for how long, size, position); and which text features move with comments (rank correlation).

## Sounds and voice (free, offline)

Each video's audio is analysed on your computer with open-source tools and written to its `.txt`: an `AUDIO:`
block, plus each scene of the prompt gets ` Audio: …` for what is heard during it. `reels.csv` gains `music`,
`song`, `song_artist`, `song_part`, `song_link`, `music_bpm`, `music_style`, `voice_language`, `voice_transcript`
and `sound_effects`.

```
AUDIO:
Song: "Beggin (original Version)" by Madcon (So Dark the Con of Man, 2007 · Hip-Hop/Rap) · the part from about 0:20 of the song
Song links: https://www.shazam.com/track/45655608/…  https://open.spotify.com/search/…  https://music.apple.com/…
Music: "original sound" by tiff (TikTok sound) · 0-11s · about 75 BPM · Pop music, Rhythm and blues
Voice (English):
  0-2s: "3, 2, 1"
Sound effects: 8-10s tools
```

| What | Tool |
|---|---|
| When music, speech and sound effects happen (AudioSet's 527 sounds) | [PANNs](https://github.com/qiuqiangkong/panns_inference) |
| What is said (transcript, language), kept apart from sung lyrics | [faster-whisper](https://github.com/SYSTRAN/faster-whisper) (`small`; `V2P_WHISPER_MODEL=medium` for harder audio) |
| Music tempo (BPM) and beats | [librosa](https://librosa.org) |
| Song name, artist, album, year, genre, which part of the song | [ShazamIO](https://github.com/shazamio/ShazamIO): a short audio fingerprint (not the audio) is sent to Shazam, one request at a time, 20 s timeout; `V2P_SONG=0` turns it off. TikTok's own sound name is shown too. Original sounds and voice-overs show "no known song". |

Setup, once (about 1 GB): run `scripts\setup-audio.cmd` (already set up? add the song step with
`%USERPROFILE%\.v2p\venv\Scripts\python -m pip install -U shazamio`). `--enrich` and History's "Update missing" add the song
to prompts made before. It creates a separate Python environment in
`%USERPROFILE%\.v2p\venv` (PyTorch's file paths are too long for the Microsoft Store Python) and downloads the
PANNs and Whisper models. Runs alongside Gemini (about 7-20 s per reel); turn off in the script with `--no-audio`.

## Speed

Everything that can run at the same time does, and each kind of work is capped at what this computer and the
platforms handle:

| Work | How it runs |
|---|---|
| Videos in the app | 3 at once with one API key, +1 per extra key (up to 6) |
| History updates | 4 prompts at once |
| Batch script | 3 at once (`--parallel N`, 1-8); `--enrich` too |
| On-screen text + cuts | 2 background workers that keep RapidOCR loaded (`V2P_OCR_WORKERS`) |
| Audio | 1 background worker that keeps PANNs + Whisper loaded, about 1 GB (`V2P_AUDIO_WORKERS`) |
| Instagram requests | at most 2 at once, 1.5 s apart (`V2P_INSTAGRAM_PARALLEL`, `V2P_INSTAGRAM_GAP_MS`) |
| Whole account list | 12 reels per request with views, likes and comments (gallery-dl): 462 reels in about 6 minutes; videos start processing as the first page arrives |
| TikTok requests | at most 4 at once |

- Within one video, the download, account stats, on-screen text, cuts, audio and Gemini overlap.
- The workers start on first use and stop after 5 idle minutes to give the memory back.
- Per-minute Gemini limits wait exactly as long as Gemini asks. When videos running at once keep getting "high
  demand" from a model, all of them move to the next model for 5 minutes instead of each retrying on its own.
- When the free daily quota runs out, link and account runs keep downloading and reading the rest locally (text,
  cuts, audio, numbers); the next run only has to write their prompts.
- Measured on a 4-core laptop: 6 reels' on-screen text, cuts and audio in 169 s instead of 413 s (2.4×), same results.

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
pnpm batch --account pickaro.us              # every reel of an Instagram account (needs instagram-cookies.txt)
```

**Whole account** (`--account <name or profile link> [outFolder]`, default `accounts/<name>/`): lists the account's
Reels tab with [gallery-dl](https://github.com/mikf/gallery-dl) (`python -m pip install -U gallery-dl`), 12 reels per
request with views, likes and comment counts, paced the way Instagram tolerates. The list is saved in
`reels-list.json` and reused for 24 hours (`--relist` to refresh); `--limit N` takes only the newest N.
`--low-res` sends the video to Gemini at low resolution, about 3x fewer tokens per video (more videos per day or
per dollar; the on-screen text is still read locally at full resolution). When the free quota runs out the run
keeps doing the local work; run the same command again later and only the prompts are left (`--stop-on-quota`
stops instead). In the app, paste a profile link (`https://www.instagram.com/name/reels/`) to add all its reels.

Writes one `.txt` per video, `ALL_PROMPTS.txt` and `reels.csv`; re-running skips finished items. Put
`GEMINI_API_KEY=...` (or `GEMINI_API_KEYS=key1,key2`) in `.env.local`; `--model <id>` picks the first model,
`--no-switch` stays on it, `--parallel N` sets how many videos run at once, `--no-ocr` skips on-screen text.
`--enrich` also adds on-screen text (with its look), cuts and audio when the original video sits next to the
prompts folder, and writes `COMMENTS_VS_TEXT.md`.

## History

The **History** tab keeps every prompt this tool has made, on this computer, even after you clear the queue:

- **Finished videos are added automatically** (with their video, so they can be re-read later).
- **Import files** brings back older prompts: pick the `ALL_PROMPTS.txt` files you downloaded from the app (several
  at once) — each is split into one prompt per video, with its link, numbers and description read back. The same
  reel found in several files becomes one entry.
- **Import folder** adds prompts made with the batch script: pick the folder with the prompt `.txt` files and
  `.reels.json` (or the video folder that contains it); videos next to the prompts are imported too.
- Each prompt shows what it's **missing** compared with what the tool reads today (views, likes/comments,
  followers, on-screen text and its look, cuts, audio). **Update missing** fills those in for every prompt:
  numbers come from the link, the rest from the saved video (or it's downloaded again from the link). Tick
  *Also refresh views, likes and comments* to bring the numbers up to date too.
- **Download** all shown prompts as one `.txt` (`ALL_PROMPTS.txt`, with every detail), the reel stats as
  `.csv`, the comments report, or one prompt's `.txt`. Search and filters choose what is shown.

The History lives in the browser you use the app in (IndexedDB), like the queue.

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
