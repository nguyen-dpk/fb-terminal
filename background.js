importScripts("ascii.js");

// Photos on Facebook's CDN can't be read by the page script (CORS), so the
// extension fetches them here and returns only the ASCII text.
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg.type !== "ascii") return;
  fetch(msg.url)
    .then(r => { if (!r.ok) throw new Error(`HTTP ${r.status}`); return r.blob(); })
    .then(blob => FBT_ASCII.fromBlob(blob, msg.cols))
    .then(art => reply({ art }), err => reply({ error: String(err.message || err) }));
  return true; // async reply
});

// Toolbar button: terminal on/off
chrome.action.onClicked.addListener(async () => {
  const { enabled = true } = await chrome.storage.local.get("enabled");
  await chrome.storage.local.set({ enabled: !enabled });
  chrome.action.setBadgeText({ text: enabled ? "off" : "" });
});
