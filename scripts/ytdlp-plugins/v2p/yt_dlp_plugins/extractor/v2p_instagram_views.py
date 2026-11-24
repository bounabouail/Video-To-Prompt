"""yt-dlp plugin (loaded with --plugin-dirs scripts/ytdlp-plugins): Instagram reel views.

When yt-dlp is logged in (a cookies.txt from your browser), it reads a reel through Instagram's media-info
request, whose `view_count` is empty for reels: the number Instagram shows as views is `play_count`. This keeps
everything yt-dlp does and only fills `view_count` from the play count. Without a login nothing changes
(Instagram doesn't give views to logged-out visitors).
"""
from yt_dlp.extractor.instagram import InstagramIE

PLAY_KEYS = ("play_count", "ig_play_count", "view_count", "video_view_count", "video_play_count")


class _V2PInstagramIE(InstagramIE, plugin_name="v2p_views"):
    def _extract_product(self, product_info, video_id=None, get_comments=True):
        info = super()._extract_product(product_info, video_id, get_comments)
        item = product_info[0] if isinstance(product_info, list) and product_info else product_info
        if isinstance(info, dict) and isinstance(item, dict) and not info.get("view_count"):
            for key in PLAY_KEYS:
                value = item.get(key)
                if isinstance(value, int) and value > 0:
                    info["view_count"] = value
                    break
        return info
