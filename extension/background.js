// Video to Prompt: Add reel — background service worker.
// Receives reel links (from the on-page button, the toolbar button or the right-click menu) and hands them to
// the Video to Prompt app running on this computer. If the app is open, the links go into that tab without a
// reload (so a running batch keeps going); otherwise the app is opened in a background tab with the links added.

const APP_HOME = "http://localhost:3000/"; // change if you run the app on another port
const APP_MATCH = ["http://localhost:3000/*", "http://127.0.0.1:3000/*"];
const REEL_PATTERNS = ["https://*.tiktok.com/*", "https://*.instagram.com/*"];

/** TikTok video/photo pages and short links; Instagram reels and posts. */
function isReelUrl(url) {
  try {
    const u = new URL(url);
    const host = u.hostname.toLowerCase();
    if (host === "vm.tiktok.com" || host === "vt.tiktok.com") return u.pathname.length > 1;
    if (host.endsWith("tiktok.com")) return /\/(video|photo)\/\d+/.test(u.pathname);
    if (host.endsWith("instagram.com")) return /^\/(?:[^/]+\/)?(reels?|p|tv)\/[A-Za-z0-9_-]+/.test(u.pathname);
  } catch {
    // not a URL
  }
  return false;
}

/** Drops tracking query strings so the same reel isn't added twice. */
function cleanUrl(url) {
  const u = new URL(url);
  return u.origin + u.pathname;
}

async function sendToApp(urls) {
  const tabs = await chrome.tabs.query({ url: APP_MATCH });
  for (const tab of tabs) {
    try {
      const res = await chrome.tabs.sendMessage(tab.id, { type: "v2p-add", urls });
      if (res && res.ok) return { ok: true, added: res.added, via: "open tab" };
    } catch {
      // that tab has no helper yet (e.g. opened before the extension was installed); try the next
    }
  }
  await chrome.tabs.create({ url: `${APP_HOME}?add=${encodeURIComponent(urls.join("\n"))}`, active: false });
  return { ok: true, added: urls.length, via: "new tab" };
}

async function flashBadge(tabId, text, color) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color, tabId });
    await chrome.action.setBadgeText({ text, tabId });
    setTimeout(() => chrome.action.setBadgeText({ text: "", tabId }).catch(() => {}), 2500);
  } catch {
    // tab closed
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "v2p-send" || !Array.isArray(msg.urls)) return;
  const urls = msg.urls.filter(isReelUrl).map(cleanUrl);
  if (!urls.length) {
    sendResponse({ ok: false, error: "Not a reel link." });
    return;
  }
  sendToApp(urls).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
  return true; // async response
});

chrome.action.onClicked.addListener(async (tab) => {
  if (tab.url && isReelUrl(tab.url)) {
    const r = await sendToApp([cleanUrl(tab.url)]);
    flashBadge(tab.id, r.ok ? (r.added ? "+1" : "✓") : "!", r.ok ? "#22c55e" : "#ef4444");
  } else {
    // Not on a reel: just open (or focus) the app.
    const [appTab] = await chrome.tabs.query({ url: APP_MATCH });
    if (appTab) {
      await chrome.tabs.update(appTab.id, { active: true });
      await chrome.windows.update(appTab.windowId, { focused: true });
    } else {
      await chrome.tabs.create({ url: APP_HOME });
    }
  }
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "v2p-add-link",
      title: "Add reel to Video to Prompt",
      contexts: ["link"],
      targetUrlPatterns: REEL_PATTERNS,
    });
    chrome.contextMenus.create({
      id: "v2p-add-page",
      title: "Add this reel to Video to Prompt",
      contexts: ["page", "video"],
      documentUrlPatterns: REEL_PATTERNS,
    });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  const url = info.menuItemId === "v2p-add-link" ? info.linkUrl : info.pageUrl;
  if (!url || !isReelUrl(url)) {
    if (tab?.id) flashBadge(tab.id, "?", "#f59e0b");
    return;
  }
  const r = await sendToApp([cleanUrl(url)]);
  if (tab?.id) flashBadge(tab.id, r.ok ? "+1" : "!", r.ok ? "#22c55e" : "#ef4444");
});
