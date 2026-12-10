// Relays heartbeats from the Meet tab to the local meetRec service.
// Done here (not in the page) so the request isn't subject to the page's CORS / local-network rules.
const SERVICE = 'http://127.0.0.1:8787/api/ext/heartbeat'; // change if you change panelPort

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== 'heartbeat') return false;
  fetch(SERVICE, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(msg.payload),
  })
    .then((r) => r.json())
    .then(sendResponse)
    .catch(() => sendResponse({ active: false, offline: true }));
  return true; // async response
});
