"""On-screen text (captions, hooks, CTAs) of a video, read locally with RapidOCR — free and offline.

Usage:  python scripts/ocr_video.py <video> [--fps 1]
Prints one JSON object: {"segments": [{"start": 0.0, "end": 3.5, "text": "..."}], "frames": N, "seconds": T}
or {"error": "..."}.

Needs ffmpeg on PATH and `python -m pip install rapidocr onnxruntime`. Frames that barely change reuse the
previous result, and consecutive frames showing the same text are merged into one timed segment.
Called by app/lib/server/ocr.ts.
"""
import difflib
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time

MIN_SCORE = 0.75  # drop low-confidence guesses (textures, blurry background text)
SAME_FRAME_DIFF = 2.0  # mean pixel difference (0-255) under which a frame counts as unchanged
SAME_TEXT_RATIO = 0.8  # text similarity to treat two frames as the same caption


def fail(msg: str, code: int = 1) -> int:
    print(json.dumps({"error": msg}))
    return code


def normalize(s: str) -> str:
    return " ".join(s.split())


def main() -> int:
    args = sys.argv[1:]
    fps = 1.0  # 1 frame/s reads the same captions as 2 frames/s in half the time (captions last > 1s)
    if "--fps" in args:
        i = args.index("--fps")
        fps = float(args[i + 1])
        del args[i : i + 2]
    if len(args) != 1 or not os.path.isfile(args[0]):
        return fail("usage: ocr_video.py <video> [--fps 1]", 2)
    video = args[0]
    try:
        import cv2
        from rapidocr import RapidOCR
    except ImportError:
        return fail("RapidOCR is not installed. Install it with:  python -m pip install -U rapidocr onnxruntime", 3)
    if not shutil.which("ffmpeg"):
        return fail("ffmpeg is not installed (needed to read video frames).", 3)

    t0 = time.time()
    tmp = tempfile.mkdtemp(prefix="v2p-ocr-")
    try:
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", video, "-vf", f"fps={fps},scale=720:-2", os.path.join(tmp, "f%05d.jpg")],
            capture_output=True, text=True,
        )
        frames = sorted(f for f in os.listdir(tmp) if f.endswith(".jpg"))
        if r.returncode != 0 or not frames:
            return fail(f"ffmpeg couldn't read frames: {r.stderr.strip()[-200:]}")

        engine = RapidOCR()
        prev_small = None
        prev_text = ""
        per_frame: list[str] = []
        for name in frames:
            path = os.path.join(tmp, name)
            img = cv2.imread(path)
            small = cv2.cvtColor(cv2.resize(img, (48, 85)), cv2.COLOR_BGR2GRAY).astype("float32")
            if prev_small is not None and float(abs(small - prev_small).mean()) < SAME_FRAME_DIFF:
                per_frame.append(prev_text)  # unchanged frame: reuse the last result
                continue
            prev_small = small
            out = engine(img)
            lines = []
            if out.txts:
                # Read top-to-bottom so multi-line captions come out in order.
                items = sorted(zip(out.boxes, out.txts, out.scores), key=lambda b: (min(p[1] for p in b[0]), min(p[0] for p in b[0])))
                lines = [normalize(t) for _, t, s in items if s >= MIN_SCORE and len(normalize(t)) >= 2]
            prev_text = " ".join(lines)
            per_frame.append(prev_text)

        # Merge consecutive frames showing (nearly) the same text.
        segments = []
        for i, text in enumerate(per_frame):
            start, end = i / fps, (i + 1) / fps
            if segments and text and difflib.SequenceMatcher(None, segments[-1]["_last"], text).ratio() >= SAME_TEXT_RATIO:
                seg = segments[-1]
                seg["end"] = end
                seg["_last"] = text
                seg["_variants"][text] = seg["_variants"].get(text, 0) + 1
            elif text:
                segments.append({"start": start, "end": end, "_last": text, "_variants": {text: 1}})
        result = []
        for seg in segments:
            # The variant seen most often (ties → the longest) is usually the cleanest read.
            text = max(seg["_variants"].items(), key=lambda kv: (kv[1], len(kv[0])))[0]
            if result and result[-1]["text"] == text and seg["start"] - result[-1]["end"] <= 1 / fps + 1e-6:
                result[-1]["end"] = round(seg["end"], 2)  # same caption after a one-frame blip
                continue
            result.append({"start": round(seg["start"], 2), "end": round(seg["end"], 2), "text": text})
        print(json.dumps({"segments": result, "frames": len(frames), "seconds": round(time.time() - t0, 1)}, ensure_ascii=False))
        return 0
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
