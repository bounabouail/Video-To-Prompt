// Runs on the Video to Prompt app page (localhost:3000). Passes reel links from the extension to the app
// with window.postMessage, so they're added without reloading the page, and reports back how many were new.

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "v2p-add" || !Array.isArray(msg.urls)) return;
  const requestId = Math.random().toString(36).slice(2);
  const onReply = (e) => {
    const d = e.data;
    if (e.source !== window || d?.source !== "v2p-app" || d.type !== "added" || d.requestId !== requestId) return;
    window.removeEventListener("message", onReply);
    window.removeEventListener("message", onReady);
    clearTimeout(timer);
    sendResponse({ ok: true, added: d.added });
  };
  window.addEventListener("message", onReply);
  // The app may still be loading its saved session; give it a few seconds to answer.
  const timer = setTimeout(() => {
    window.removeEventListener("message", onReply);
    sendResponse({ ok: false });
  }, 8000);
  const post = () =>
    window.postMessage({ source: "v2p-extension", type: "add-links", urls: msg.urls, requestId }, window.location.origin);
  post();
  // If the app wasn't listening yet, send again as soon as it says it's ready.
  const onReady = (e) => {
    if (e.source === window && e.data?.source === "v2p-app" && e.data.type === "ready") {
      window.removeEventListener("message", onReady);
      post();
    }
  };
  window.addEventListener("message", onReady);
  setTimeout(() => window.removeEventListener("message", onReady), 8000);
  return true; // async response
});
