"""Every reel of an Instagram account, with its views, likes and comment count, via gallery-dl
(https://github.com/mikf/gallery-dl), which pages through the account's Reels tab 12 reels per request and
spaces its requests out the way Instagram tolerates. So a 1,000-reel account takes about 85 requests instead of
1,000, and the numbers (including views) come straight from the list.

Usage:  python scripts/ig_reels_list.py <username> --cookies instagram-cookies.txt [--limit N]
Prints one JSON object per line, as soon as each page arrives:
  {"reel": {"code", "url", "views", "likes", "comments", "pinned", "commentsOff", "countsHidden"}}
  ... then {"done": <count>}   or   {"error": "..."}
Needs a logged-in session (the cookies.txt): Instagram only shows a few reels to logged-out visitors.
Called by scripts/batch-prompts.mjs (--account) and app/lib/server/instagram-reels.ts.
"""
import json
import os
import shutil
import sys
import tempfile


def out(obj) -> None:
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def as_int(v):
    return v if isinstance(v, int) and v >= 0 else None


def main() -> int:
    args = sys.argv[1:]
    cookies = None
    limit = 0
    if "--cookies" in args:
        i = args.index("--cookies")
        cookies = args[i + 1] if i + 1 < len(args) else None
        del args[i : i + 2]
    if "--limit" in args:
        i = args.index("--limit")
        try:
            limit = max(0, int(args[i + 1]))
        except (IndexError, ValueError):
            limit = 0
        del args[i : i + 2]
    if len(args) != 1 or not args[0].strip():
        out({"error": "usage: ig_reels_list.py <username> --cookies <file> [--limit N]"})
        return 2
    username = args[0].strip().lstrip("@").strip("/")
    if not cookies or not os.path.isfile(cookies):
        out({"error": "Listing a whole account needs your Instagram login: save instagram-cookies.txt in the project folder."})
        return 2
    try:
        from gallery_dl import config, extractor
    except ImportError:
        out({"error": "gallery-dl is not installed. Install it with:  python -m pip install -U gallery-dl"})
        return 3

    # gallery-dl may write refreshed cookies back: give it a private copy so the user's file is never changed.
    tmpdir = tempfile.mkdtemp(prefix="v2p-gdl-")
    try:
        jar = os.path.join(tmpdir, "cookies.txt")
        shutil.copyfile(cookies, jar)
        config.set(("extractor",), "cookies", jar)
        config.set(("extractor",), "cookies-update", False)
        config.set(("output",), "mode", "null")
        config.set(("output",), "log", {"level": "error"})
        ex = extractor.find(f"https://www.instagram.com/{username}/reels/")
        if ex is None:
            out({"error": f"Not an Instagram account name: {username}"})
            return 2
        ex.initialize()
        if hasattr(ex, "_init"):
            ex._init()
        seen = set()
        for item in ex.api.user_reels(ex.item):
            m = item.get("media") or {}
            code = m.get("code")
            if not code or code in seen:
                continue
            seen.add(code)
            hidden = bool(m.get("like_and_view_counts_disabled"))
            out(
                {
                    "reel": {
                        "code": code,
                        "url": f"https://www.instagram.com/reel/{code}/",
                        "views": as_int(m.get("play_count")) or as_int(m.get("ig_play_count")) or as_int(m.get("view_count")),
                        "likes": None if hidden else as_int(m.get("like_count")),
                        "comments": as_int(m.get("comment_count")),
                        "pinned": bool(m.get("clips_tab_pinned_user_ids")),
                        "commentsOff": bool(m.get("comments_disabled")),
                        "countsHidden": hidden,
                    }
                }
            )
            if limit and len(seen) >= limit:
                break
        out({"done": len(seen)})
        return 0
    except Exception as e:  # gallery-dl raises its own types for login walls, private accounts, rate limits
        text = str(e) or e.__class__.__name__
        low = text.lower()
        if "login" in low or "redirect" in low:
            text = f"Instagram asked to log in again ({text}). Re-export instagram-cookies.txt from your browser."
        elif "429" in low or "rate" in low or "wait" in low:
            text = f"Instagram is rate-limiting this account's requests ({text}). Try again in an hour."
        elif "private" in low:
            text = "This account is private."
        elif "not found" in low or "404" in low:
            text = f"Account not found: {username}"
        out({"error": text, "partial": len(locals().get("seen", ()))})
        return 1
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
