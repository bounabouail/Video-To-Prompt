"""On-screen text (captions, hooks, CTAs) of a video and its camera cuts, read locally — free and offline.

Usage:  python scripts/ocr_video.py <video> [--fps 1] [--no-shots]
Prints one JSON object or {"error": "..."}:
  {"segments": [{"start": 0.0, "end": 3.5, "text": "...",
                 "blocks": [{"text", "box": [x0, y0, x1, y1] (0-1 of the frame), "position": "top center",
                             "heightPct": 4.2, "px1080": 80, "size": "large", "lines": 2, "caps": true,
                             "sheet": 1}]}],
   "shots": [{"start": 0.0, "end": 2.3}], "fontSheet": "<base64 jpg of the captions, numbered>" | null,
   "frameSize": [w, h], "frames": N, "seconds": T}

Text: RapidOCR (https://github.com/RapidAI/RapidOCR) at 1 frame/s; frames that barely change reuse the previous
result, and consecutive frames showing the same text are merged into one timed segment. Each caption's placement
and size come from its detected text box; px1080 is the line height on a 1080-px-wide canvas. fontSheet stacks the
caption crops, numbered, so an AI vision model can name the font, weight, color and outline (app/lib/text-style.ts).
Cuts: PySceneDetect (https://github.com/Breakthrough/PySceneDetect), AdaptiveDetector.
Needs ffmpeg on PATH and `python -m pip install rapidocr onnxruntime scenedetect`. Called by app/lib/server/ocr.ts.
"""
import base64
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
FRAME_W = 720  # frames are read at this width
MAX_SHEET_CROPS = 8


def fail(msg: str, code: int = 1) -> int:
    print(json.dumps({"error": msg}))
    return code


def normalize(s: str) -> str:
    return " ".join(s.split())


# ---------- caption geometry ----------

def position_name(cx: float, cy: float) -> str:
    v = "top" if cy < 0.33 else ("bottom" if cy > 0.67 else "middle")
    h = "left" if cx < 0.38 else ("right" if cx > 0.62 else "center")
    return f"{v} {h}"


def size_name(height_pct: float) -> str:
    if height_pct < 2.2:
        return "small"
    if height_pct < 3.6:
        return "medium"
    if height_pct < 5.5:
        return "large"
    return "extra large"


def blocks_from_lines(img, lines):
    """Groups OCR lines that sit together (stacked, similar size) into caption blocks."""
    H, W = img.shape[:2]
    lines = sorted(lines, key=lambda l: (l["y0"], l["x0"]))
    groups = []
    for ln in lines:
        h = ln["y1"] - ln["y0"]
        for g in groups:
            last = g[-1]
            lh = last["y1"] - last["y0"]
            gap = ln["y0"] - last["y1"]
            overlap_x = min(ln["x1"], last["x1"]) - max(ln["x0"], last["x0"])
            if gap < 0.9 * max(h, lh) and 0.6 < h / max(lh, 1) < 1.6 and overlap_x > -0.1 * W:
                g.append(ln)
                break
        else:
            groups.append([ln])
    out = []
    for g in groups:
        x0, y0 = min(l["x0"] for l in g), min(l["y0"] for l in g)
        x1, y1 = max(l["x1"] for l in g), max(l["y1"] for l in g)
        heights = sorted(l["y1"] - l["y0"] for l in g)
        lh = heights[len(heights) // 2]
        text = " ".join(l["text"] for l in g)
        letters = [c for c in text if c.isalpha()]
        out.append({
            "text": text,
            "box": [round(x0 / W, 3), round(y0 / H, 3), round(x1 / W, 3), round(y1 / H, 3)],
            "position": position_name((x0 + x1) / 2 / W, (y0 + y1) / 2 / H),
            "heightPct": round(float(100 * lh / H), 1),
            "px1080": int(round(lh / W * 1080)),
            "size": size_name(100 * lh / H),
            "lines": len(g),
            "caps": bool(letters) and sum(c.isupper() for c in letters) / len(letters) > 0.85,
            "_crop": (int(x0), int(y0), int(x1), int(y1)),
        })
    return out


# ---------- cuts ----------

def detect_shots(video: str, duration: float):
    try:
        from scenedetect import AdaptiveDetector, detect
    except ImportError:
        return None
    try:
        scenes = detect(video, AdaptiveDetector())
    except Exception:
        return None
    if not scenes:
        return [{"start": 0.0, "end": round(duration, 2)}] if duration else []
    return [{"start": round(a.seconds, 2), "end": round(b.seconds, 2)} for a, b in scenes]


def font_sheet(images):
    """One image with every distinct caption crop stacked and numbered, for an AI font guess."""
    import cv2
    import numpy as np

    if not images:
        return None
    w = 640
    rows = []
    for i, crop in enumerate(images[:MAX_SHEET_CROPS], 1):
        scale = min(w / crop.shape[1], 160 / crop.shape[0], 3.0)
        c = cv2.resize(crop, (max(1, int(crop.shape[1] * scale)), max(1, int(crop.shape[0] * scale))))
        row = np.full((c.shape[0] + 16, w + 50, 3), 40, "uint8")
        row[8:8 + c.shape[0], 50:50 + c.shape[1]] = c
        cv2.putText(row, str(i), (10, row.shape[0] // 2 + 10), cv2.FONT_HERSHEY_SIMPLEX, 0.9, (0, 255, 255), 2)
        rows.append(row)
    sheet = np.vstack(rows)
    ok, buf = cv2.imencode(".jpg", sheet, [cv2.IMWRITE_JPEG_QUALITY, 85])
    return base64.b64encode(buf.tobytes()).decode("ascii") if ok else None


class Fail(Exception):
    pass


_engine = None


def get_engine():
    """The OCR engine, created once per process (a --serve worker keeps it for every video)."""
    global _engine
    if _engine is None:
        from rapidocr import RapidOCR

        threads = int(os.environ.get("V2P_OCR_THREADS", "0") or 0)
        params = {"Global.log_level": "error"}
        if threads > 0:
            params["EngineConfig.onnxruntime.intra_op_num_threads"] = threads
        _engine = RapidOCR(params=params)
    return _engine


def read_video(video: str, fps: float = 1.0, shots_on: bool = True) -> dict:
    """On-screen text (timed, with placement/size), camera cuts and the font sheet for one video."""
    import cv2
    from concurrent.futures import ThreadPoolExecutor

    if not os.path.isfile(video):
        raise Fail(f"video not found: {video}")
    t0 = time.time()
    tmp = tempfile.mkdtemp(prefix="v2p-ocr-")
    # Cuts are found from the full video at the same time as the text is read (PySceneDetect decodes on its own).
    side = ThreadPoolExecutor(max_workers=1)
    shots_future = side.submit(detect_shots, video, 0.0) if shots_on else None
    try:
        r = subprocess.run(
            ["ffmpeg", "-v", "error", "-y", "-i", video, "-vf", f"fps={fps},scale={FRAME_W}:-2", os.path.join(tmp, "f%05d.jpg")],
            capture_output=True, text=True,
        )
        frames = sorted(f for f in os.listdir(tmp) if f.endswith(".jpg"))
        if r.returncode != 0 or not frames:
            raise Fail(f"ffmpeg couldn't read frames: {r.stderr.strip()[-200:]}")

        engine = get_engine()
        prev_small = None
        prev = ("", [], None)
        per_frame = []  # (text, blocks, img)
        frame_size = None
        for name in frames:
            img = cv2.imread(os.path.join(tmp, name))
            frame_size = [img.shape[1], img.shape[0]]
            small = cv2.cvtColor(cv2.resize(img, (48, 85)), cv2.COLOR_BGR2GRAY).astype("float32")
            if prev_small is not None and float(abs(small - prev_small).mean()) < SAME_FRAME_DIFF:
                per_frame.append(prev)  # unchanged frame: reuse the last result
                continue
            prev_small = small
            out = engine(img)
            lines = []
            if out.txts:
                for b, t, s in zip(out.boxes, out.txts, out.scores):
                    t = normalize(t)
                    if s < MIN_SCORE or len(t) < 2:
                        continue
                    xs, ys = [float(p[0]) for p in b], [float(p[1]) for p in b]
                    lines.append({"text": t, "x0": min(xs), "y0": min(ys), "x1": max(xs), "y1": max(ys)})
            blocks = blocks_from_lines(img, lines) if lines else []
            # Read top-to-bottom so multi-line captions come out in order.
            text = " ".join(b["text"] for b in blocks)
            prev = (text, blocks, img)
            per_frame.append(prev)

        # Merge consecutive frames showing (nearly) the same text.
        segments = []
        for i, (text, blocks, img) in enumerate(per_frame):
            start, end = i / fps, (i + 1) / fps
            if segments and text and difflib.SequenceMatcher(None, segments[-1]["_last"], text).ratio() >= SAME_TEXT_RATIO:
                seg = segments[-1]
                seg["end"] = end
                seg["_last"] = text
                seg["_variants"].setdefault(text, [0, blocks, img])[0] += 1
            elif text:
                segments.append({"start": start, "end": end, "_last": text, "_variants": {text: [1, blocks, img]}})
        result = []
        crops = []
        for seg in segments:
            # The variant seen most often (ties → the longest) is usually the cleanest read.
            text, (_, blocks, img) = max(seg["_variants"].items(), key=lambda kv: (kv[1][0], len(kv[0])))
            if result and result[-1]["text"] == text and seg["start"] - result[-1]["end"] <= 1 / fps + 1e-6:
                result[-1]["end"] = round(seg["end"], 2)  # same caption after a one-frame blip
                continue
            for b in blocks:
                x0, y0, x1, y1 = b.pop("_crop")
                if len(crops) < MAX_SHEET_CROPS and len(b["text"]) >= 4:
                    crops.append(img[max(0, y0 - 4):y1 + 4, max(0, x0 - 4):x1 + 4])
                    b["sheet"] = len(crops)  # its number in fontSheet
            result.append({"start": round(seg["start"], 2), "end": round(seg["end"], 2), "text": text, "blocks": blocks})

        duration = len(frames) / fps
        try:
            p = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", video],
                               capture_output=True, text=True)
            duration = float(p.stdout.strip())
        except Exception:
            pass
        shots = shots_future.result() if shots_future else None
        if shots == [{"start": 0.0, "end": 0.0}] or shots == []:
            shots = [{"start": 0.0, "end": round(duration, 2)}]
        return {
            "segments": result,
            "shots": shots,
            "duration": round(duration, 2),
            "fontSheet": font_sheet(crops),
            "frameSize": frame_size,
            "frames": len(frames),
            "seconds": round(time.time() - t0, 1),
        }
    finally:
        side.shutdown(wait=False)
        shutil.rmtree(tmp, ignore_errors=True)


def serve() -> int:
    """Worker mode: one JSON request per stdin line {"id", "video", "fps"?, "shots"?}; one JSON answer per line
    {"id", "result"} or {"id", "error"}. Keeps the OCR engine loaded between videos (app/lib/server/py-worker.ts)."""
    real_stdout = sys.stdout
    sys.stdout = sys.stderr  # library chatter must not mix with the answers
    try:
        get_engine()
    except Exception as e:  # noqa: BLE001
        real_stdout.write(json.dumps({"fatal": f"RapidOCR couldn't start: {e}"}) + "\n")
        real_stdout.flush()
        return 3
    real_stdout.write(json.dumps({"ready": True}) + "\n")
    real_stdout.flush()
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except ValueError:
            continue
        try:
            res = {"id": req.get("id"), "result": read_video(req["video"], float(req.get("fps") or 1.0), req.get("shots", True) is not False)}
        except Fail as e:
            res = {"id": req.get("id"), "error": str(e)}
        except Exception as e:  # noqa: BLE001
            res = {"id": req.get("id"), "error": f"{type(e).__name__}: {e}"}
        real_stdout.write(json.dumps(res, ensure_ascii=False) + "\n")
        real_stdout.flush()
    return 0


def main() -> int:
    args = sys.argv[1:]
    try:
        import cv2  # noqa: F401
        import rapidocr  # noqa: F401
    except ImportError:
        return fail("RapidOCR is not installed. Install it with:  python -m pip install -U rapidocr onnxruntime", 3)
    if not shutil.which("ffmpeg"):
        return fail("ffmpeg is not installed (needed to read video frames).", 3)
    if "--serve" in args:
        return serve()
    fps = 1.0  # 1 frame/s reads the same captions as 2 frames/s in half the time (captions last > 1s)
    if "--fps" in args:
        i = args.index("--fps")
        fps = float(args[i + 1])
        del args[i : i + 2]
    shots_on = "--no-shots" not in args
    args = [a for a in args if a != "--no-shots"]
    if len(args) != 1 or not os.path.isfile(args[0]):
        return fail("usage: ocr_video.py <video> [--fps 1] [--no-shots] | --serve", 2)
    try:
        print(json.dumps(read_video(args[0], fps, shots_on), ensure_ascii=False))
        return 0
    except Fail as e:
        return fail(str(e))


if __name__ == "__main__":
    sys.exit(main())
