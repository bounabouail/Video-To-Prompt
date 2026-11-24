"""What can be heard in a video: voice (transcript), music (where, tempo, style) and sound effects — offline.

Usage:  <venv python> scripts/audio_analyze.py <video>
Prints one JSON object on the last line:
  {"duration", "language", "voice": [{start, end, text}], "lyrics": [{start, end, text}],
   "music": {"segments": [{start, end}], "coverage", "bpm", "beats": [...], "style": [...]},
   "effects": [{start, end, label, score}], "seconds"}
or {"error": "..."}.

Open-source tools, all running on this computer:
  - PANNs (Cnn14 sound-event detection, AudioSet's 527 sound classes) — when music, speech and effects happen
  - faster-whisper — speech to text (model "medium" if downloaded, otherwise "small"; V2P_WHISPER_MODEL overrides)
  - librosa — music tempo (BPM) and beat times
Runs in its own Python environment (default C:\\Users\\<you>\\.v2p\\venv) because PyTorch's file paths are too
long for the Microsoft Store Python. Called by app/lib/server/audio.ts.
"""
import contextlib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import warnings
from pathlib import Path

warnings.filterwarnings("ignore")

SR = 32000  # PANNs sample rate
BIN = 0.5  # seconds per analysis bin
PANNS_DIR = Path.home() / "panns_data"

# AudioSet label index groups (see ~/panns_data/class_labels_indices.csv)
VOICE = range(0, 6)  # speech, male/female/child speech, conversation, narration
SINGING = range(27, 38)  # singing, choir, rapping, humming...
MUSIC = 137  # "Music"
MUSIC_DETAIL = range(138, 283)  # instruments, genres, moods
IGNORE = set(range(500, 527)) | {6, 7}  # silence, room tone, noise, babbling, speech synthesizer
VOICE_LIKE = set(VOICE) | set(SINGING) | set(range(8, 16))  # shouts/whispers count as voice, not effects

THRESH = {"music": 0.3, "voice": 0.3, "effect": 0.25, "style": 0.08}
GENERIC_STYLE = {"Musical instrument", "Plucked string instrument", "Music of Asia", "Background music", "Theme music"}


def fail(msg, code=1):
    print(json.dumps({"error": msg}))
    return code


def segments_from(mask, min_len=1.0, max_gap=1.0):
    """Turn per-bin booleans into [start, end] segments, bridging short gaps and dropping blips."""
    segs = []
    start = None
    for i, on in enumerate(list(mask) + [False]):
        t = i * BIN
        if on and start is None:
            start = t
        elif not on and start is not None:
            if segs and start - segs[-1][1] <= max_gap:
                segs[-1][1] = t
            else:
                segs.append([start, t])
            start = None
    return [[round(a, 2), round(b, 2)] for a, b in segs if b - a >= min_len]


def whisper_model_name():
    # "small" is ~3x faster than "medium" on a laptop CPU with good accuracy; set V2P_WHISPER_MODEL=medium
    # for the hardest audio (heavy accents, loud music), or "base" for speed.
    return os.environ.get("V2P_WHISPER_MODEL", "small")


def main():
    if len(sys.argv) != 2 or not os.path.isfile(sys.argv[1]):
        return fail("usage: audio_analyze.py <video>", 2)
    video = sys.argv[1]
    try:
        import numpy as np
        import librosa
        from faster_whisper import WhisperModel
        from panns_inference import SoundEventDetection, labels
    except ImportError as e:
        return fail(f"Audio tools are missing ({e.name}). Run scripts\\setup-audio.cmd once.", 3)
    if not shutil.which("ffmpeg"):
        return fail("ffmpeg is not installed (needed to read the audio).", 3)
    if not (PANNS_DIR / "Cnn14_DecisionLevelMax.pth").exists():
        return fail("The PANNs model is missing. Run scripts\\setup-audio.cmd once.", 3)

    t0 = time.time()
    tmp = tempfile.mkdtemp(prefix="v2p-audio-")
    try:
        wav = os.path.join(tmp, "a.wav")
        r = subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", video, "-vn", "-ac", "1", "-ar", str(SR), wav], capture_output=True, text=True)
        if r.returncode != 0 or not os.path.exists(wav):
            if "does not contain any stream" in r.stderr or "Output file is empty" in r.stderr or "matches no streams" in r.stderr:
                print(json.dumps({"duration": 0, "noAudio": True, "voice": [], "lyrics": [], "music": None, "effects": [], "seconds": 0}))
                return 0
            return fail(f"ffmpeg couldn't read the audio: {r.stderr.strip()[-200:]}")
        audio, _ = librosa.load(wav, sr=SR, mono=True)
        duration = len(audio) / SR
        if duration < 0.3 or float(np.sqrt(np.mean(audio**2))) < 1e-4:
            print(json.dumps({"duration": round(duration, 2), "noAudio": True, "voice": [], "lyrics": [], "music": None, "effects": [], "seconds": round(time.time() - t0, 1)}))
            return 0

        # Load Whisper in the background while PANNs works (both release the GIL), to save ~8 s per video.
        from concurrent.futures import ThreadPoolExecutor

        pool = ThreadPoolExecutor(max_workers=1)
        whisper_future = pool.submit(lambda: WhisperModel(whisper_model_name(), device="cpu", compute_type="int8"))

        # 1) Sound events over time (PANNs). Its loader prints to stdout, so keep that off our JSON.
        with contextlib.redirect_stdout(sys.stderr):
            sed = SoundEventDetection(checkpoint_path=str(PANNS_DIR / "Cnn14_DecisionLevelMax.pth"), device="cpu")
            framewise = sed.inference(audio[None, :])[0]  # (frames, 527), ~100 frames/s
        n_bins = max(1, int(np.ceil(duration / BIN)))
        per_bin = len(framewise) / n_bins
        bins = np.stack([framewise[int(i * per_bin): max(int((i + 1) * per_bin), int(i * per_bin) + 1)].max(axis=0) for i in range(n_bins)])

        music_p = bins[:, MUSIC]
        voice_p = bins[:, list(VOICE)].max(axis=1)
        sing_p = bins[:, list(SINGING)].max(axis=1)

        music_segs = segments_from(music_p > THRESH["music"])
        music_bins = music_p > THRESH["music"]
        coverage = float(music_bins.mean())

        # Music style: strongest instruments / genres / moods while music plays.
        style = []
        if music_bins.any():
            peaks = bins[music_bins][:, list(MUSIC_DETAIL)].max(axis=0)
            for j in np.argsort(-peaks):
                name = labels[MUSIC_DETAIL[j]]
                if peaks[j] < THRESH["style"] or len(style) >= 3:
                    break
                if name not in GENERIC_STYLE:
                    style.append(name)

        # Sound effects: everything that isn't voice, music or room tone, above a stricter threshold.
        effects = []
        for c in range(len(labels)):
            if c in IGNORE or c in VOICE_LIKE or c == MUSIC or c in MUSIC_DETAIL:
                continue
            on = bins[:, c] > THRESH["effect"]
            if not on.any():
                continue
            for a, b in segments_from(on, min_len=0.5, max_gap=0.5):
                peak = float(bins[int(a / BIN): max(int(b / BIN), int(a / BIN) + 1), c].max())
                effects.append({"start": a, "end": b, "label": labels[c], "score": round(peak, 2)})
        effects.sort(key=lambda e: -e["score"])
        effects = sorted(effects[:12], key=lambda e: e["start"])

        # 2) Tempo and beats when there's enough music (librosa).
        bpm, beats = None, []
        if coverage >= 0.3:
            tempo, beat_frames = librosa.beat.beat_track(y=audio, sr=SR)
            tempo = float(np.atleast_1d(tempo)[0])
            if 50 <= tempo <= 220:
                bpm = round(tempo)
                beats = [round(float(t), 2) for t in librosa.frames_to_time(beat_frames, sr=SR)][:64]

        # 3) Speech to text (faster-whisper). Sung lyrics are kept apart from spoken voice.
        voice, lyrics, language, lang_p = [], [], None, None
        if (voice_p > 0.15).any() or (sing_p > 0.15).any():
            with contextlib.redirect_stdout(sys.stderr):
                model = whisper_future.result()
                # Pass samples, not the file: faster-whisper's own file reader breaks with newer PyAV versions.
                audio16 = librosa.resample(audio, orig_sr=SR, target_sr=16000).astype(np.float32)
                segs, info = model.transcribe(audio16, vad_filter=True, beam_size=1, condition_on_previous_text=False)
                segs = list(segs)
            language, lang_p = info.language, round(float(info.language_probability), 2)
            for s in segs:
                text = s.text.strip()
                if not text or s.end - s.start < 0.3 or (s.no_speech_prob > 0.6 and s.avg_logprob < -1.0):
                    continue  # too short to be real, or a likely hallucination over music or silence
                a, b = int(s.start / BIN), max(int(np.ceil(s.end / BIN)), int(s.start / BIN) + 1)
                v, g = float(voice_p[a:b].mean()), float(sing_p[a:b].mean())
                item = {"start": round(float(s.start), 2), "end": round(float(s.end), 2), "text": text}
                (lyrics if g > v and g > 0.2 else voice).append(item)

        out = {
            "duration": round(duration, 2),
            "language": language,
            "languageProbability": lang_p,
            "voice": voice,
            "lyrics": lyrics,
            "music": {"segments": music_segs, "coverage": round(coverage, 2), "bpm": bpm, "beats": beats, "style": style}
            if music_segs
            else None,
            "effects": effects,
            "seconds": round(time.time() - t0, 1),
        }
        print(json.dumps(out, ensure_ascii=False))
        pool.shutdown(wait=False)
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
