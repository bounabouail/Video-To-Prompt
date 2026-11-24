"""Public stats for one Instagram account, via instaloader (https://github.com/instaloader/instaloader).

Usage:  python scripts/ig_profile.py <username> [--cookies instagram-cookies.txt]
Prints one JSON object: {"username", "followers", "postsCount", "latestPostDate", "isPrivate"} or {"error"}.
Without a login Instagram returns followers and recent posts to logged-out visitors, but not the total post
count (postsCount is usually null) and it refuses lookups more often. With --cookies (a cookies.txt exported from
your logged-in browser) the lookup runs as you. Called by app/lib/server/instagram-profile.ts.
"""
import json
import sys


def login_from_cookies(loader, path: str) -> None:
    """Uses the Instagram session in a Netscape cookies.txt (browser export). Silently stays logged out if invalid."""
    import http.cookiejar

    try:
        jar = http.cookiejar.MozillaCookieJar(path)
        jar.load(ignore_discard=True, ignore_expires=True)
        session = {c.name: c.value for c in jar if "instagram.com" in c.domain}
        if "sessionid" not in session:
            return
        # Send the session's cookies with the lookups (Instagram refuses fewer of them), but don't switch
        # instaloader to its logged-in queries: Instagram answers those with "feedback_required" (an anti-
        # automation check on the account), so the total post count stays unavailable.
        loader.context.load_session("", session)
    except Exception:
        pass


def main() -> int:
    args = sys.argv[1:]
    cookies = None
    if "--cookies" in args:
        i = args.index("--cookies")
        cookies = args[i + 1] if i + 1 < len(args) else None
        del args[i : i + 2]
    if len(args) != 1 or not args[0].strip():
        print(json.dumps({"error": "usage: ig_profile.py <username> [--cookies file]"}))
        return 2
    username = args[0].strip().lstrip("@")
    try:
        import instaloader
    except ImportError:
        print(json.dumps({"error": "instaloader is not installed. Install it with:  python -m pip install -U instaloader"}))
        return 3

    loader = instaloader.Instaloader(
        quiet=True,
        download_pictures=False,
        download_videos=False,
        download_video_thumbnails=False,
        save_metadata=False,
        max_connection_attempts=1,
        request_timeout=20,  # default is 300s; a stuck request should fail fast (the caller retries once)
    )
    if cookies:
        login_from_cookies(loader, cookies)
    try:
        profile = instaloader.Profile.from_username(loader.context, username)
        out = {
            "username": profile.username,
            "followers": profile.followers,
            "postsCount": profile.mediacount,  # null for logged-out visitors
            "isPrivate": profile.is_private,
            "latestPostDate": None,
        }
        if not profile.is_private:
            # The feed is newest-first, but up to 3 pinned posts come first and can be older or newer,
            # so read until the first non-pinned post and keep the newest date seen.
            newest = None
            for i, post in enumerate(profile.get_posts()):
                d = post.date_utc
                newest = d if newest is None or d > newest else newest
                if not getattr(post, "is_pinned", False) or i >= 4:
                    break
            if newest is not None:
                out["latestPostDate"] = newest.date().isoformat()
        print(json.dumps(out))
        return 0
    except instaloader.exceptions.ProfileNotExistsException:
        print(json.dumps({"error": f"Instagram account @{username} not found (deleted or renamed)."}))
    except instaloader.exceptions.InstaloaderException as e:
        msg = str(e)
        if any(s in msg for s in ("ConnectTimeout", "timed out", "Max retries", "ConnectionError")):
            text = "Instagram didn't answer (connection timed out)."
        elif "429" in msg or "Please wait" in msg or "rate" in msg.lower():
            text = "Instagram is rate-limiting account lookups."
        elif "401" in msg or "login" in msg.lower():
            text = "Instagram asked for a login for this lookup."
        else:
            text = f"Instagram refused the lookup: {msg[:160]}"
        print(json.dumps({"error": text, "transient": True}))
    return 1


if __name__ == "__main__":
    sys.exit(main())
