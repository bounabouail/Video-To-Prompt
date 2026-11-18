// Runs on tiktok.com and instagram.com. Shows a small "Add to Video to Prompt" button whenever the page is a
// single reel / video / post (TikTok: /@user/video/123, Instagram: /reel/…, /reels/…, /p/…). Both sites change
// pages without reloading, so the address is checked twice a second. The button lives in a shadow root so the
// site's styles can't break it.

(() => {
  if (window.__v2pReelButton) return;
  window.__v2pReelButton = true;

  const isReel = (href) => {
    try {
      const u = new URL(href);
      if (u.hostname.endsWith("tiktok.com")) return /\/(video|photo)\/\d+/.test(u.pathname);
      if (u.hostname.endsWith("instagram.com")) return /^\/(?:[^/]+\/)?(reels?|p|tv)\/[A-Za-z0-9_-]+/.test(u.pathname);
    } catch {
      // ignore
    }
    return false;
  };

  const host = document.createElement("div");
  host.style.cssText = "position:fixed;right:20px;bottom:88px;z-index:2147483647;display:none;";
  const root = host.attachShadow({ mode: "open" });
  root.innerHTML = `
    <style>
      button {
        all: initial; box-sizing: border-box; display: inline-flex; align-items: center; gap: 8px;
        padding: 10px 14px 10px 10px; border-radius: 999px; cursor: pointer;
        font: 600 13px/1 system-ui, -apple-system, "Segoe UI", sans-serif; color: #fff;
        background: linear-gradient(135deg, #6366f1, #8b5cf6);
        box-shadow: 0 6px 20px rgba(0,0,0,.35); transition: transform .12s ease, opacity .2s ease;
      }
      button:hover { transform: translateY(-1px); }
      button:focus-visible { outline: 3px solid #c7d2fe; outline-offset: 2px; }
      button[data-state="busy"] { opacity: .8; cursor: progress; }
      button[data-state="ok"] { background: #16a34a; }
      button[data-state="error"] { background: #dc2626; }
      .logo { display: inline-grid; place-items: center; width: 22px; height: 22px; border-radius: 6px;
              background: rgba(255,255,255,.2); font-size: 10px; letter-spacing: -.02em; }
      @media (prefers-reduced-motion: reduce) { button { transition: none; } }
    </style>
    <button type="button" title="Send this reel to your Video to Prompt app">
      <span class="logo">V2P</span><span class="label">Add to Video to Prompt</span>
    </button>`;
  const button = root.querySelector("button");
  const label = root.querySelector(".label");
  let resetTimer = null;

  const setState = (state, text, ms) => {
    button.dataset.state = state;
    label.textContent = text;
    clearTimeout(resetTimer);
    if (ms) resetTimer = setTimeout(() => setState("idle", "Add to Video to Prompt"), ms);
  };

  button.addEventListener("click", async () => {
    if (button.dataset.state === "busy") return;
    setState("busy", "Adding…");
    try {
      const res = await chrome.runtime.sendMessage({ type: "v2p-send", urls: [location.href] });
      if (!res?.ok) throw new Error(res?.error || "failed");
      if (res.via === "new tab") setState("ok", "Added, app opened in a new tab", 3000);
      else setState("ok", res.added ? "Added to Video to Prompt" : "Already in your list", 2500);
    } catch (e) {
      const msg = /Extension context invalidated/i.test(String(e)) ? "Reload this page, then try again" : "Couldn't reach the app";
      setState("error", msg, 3500);
    }
  });

  let last = "";
  const update = () => {
    if (location.href === last) return;
    last = location.href;
    host.style.display = isReel(last) ? "block" : "none";
    if (button.dataset.state !== "busy") setState("idle", "Add to Video to Prompt");
  };

  const mount = () => {
    if (!document.body) return setTimeout(mount, 200);
    document.body.appendChild(host);
    update();
    setInterval(update, 500);
  };
  mount();
})();
