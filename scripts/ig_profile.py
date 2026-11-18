"""Public stats for one Instagram account, via instaloader (https://github.com/instaloader/instaloader).

Usage:  python scripts/ig_profile.py <username>
Prints one JSON object: {"username", "followers", "postsCount", "latestPostDate", "isPrivate"} or {"error"}.
No login: Instagram returns followers and recent posts to logged-out visitors, but not the total post count
(postsCount is usually null). Called by app/lib/server/instagram-profile.ts.
"""
import json
import sys


def main() -> int:
    if len(sys.argv) != 2 or not sys.argv[1].strip():
        print(json.dumps({"error": "usage: ig_profile.py <username>"}))
        return 2
    username = sys.argv[1].strip().lstrip("@")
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
