// meetRec content script for meet.google.com.
// It acts only while the local meetRec service has a session running for THIS meeting code, so the
// profile can still be used normally at other times. It never joins with the microphone on.
(() => {
  const LOOP_MS = 3000;
  const HEARTBEAT_MS = 10000;
  const JOIN_COOLDOWN_MS = 20000;

  const code = (location.pathname.match(/^\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i) || [])[1]?.toLowerCase();
  if (!code) return; // Meet home page etc.

  let lastHeartbeat = 0;
  let lastState = null;
  let lastJoinClick = 0;
  let service = { active: false };

  const ENDED_PHRASES = [
    'you left the meeting',
    "you've left the meeting",
    'you left the call',
    'the call has ended',
    'the meeting has ended',
    'your host ended the meeting',
    "you've been removed from the meeting",
    'you have been removed from the meeting',
    'someone in the call denied your request',
    'no one responded to your request',
    "you can't join this video call",
    'you can’t join this video call',
  ];
  const WAITING_PHRASES = [
    'asking to be let in',
    "you'll join the call when someone lets you in",
    'you’ll join the call when someone lets you in',
    'asking to join',
  ];

  const visible = (el) => !!(el && el.isConnected && (el.offsetWidth || el.offsetHeight || el.getClientRects().length));
  const buttons = () => [...document.querySelectorAll('button, [role="button"]')].filter(visible);
  const label = (el) => (el.getAttribute('aria-label') || '').trim();
  const text = (el) => (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ');

  function findButtonByText(...wanted) {
    const want = wanted.map((w) => w.toLowerCase());
    for (const w of want) {
      const b = buttons().find((el) => text(el).toLowerCase() === w || label(el).toLowerCase() === w);
      if (b) return b;
    }
    return null;
  }
  const findByLabelStart = (re) => buttons().find((el) => re.test(label(el)));

  function bodyText() {
    return (document.body?.innerText || '').toLowerCase();
  }

  function detectState() {
    if (findByLabelStart(/^leave call/i)) return { state: 'in_call' };
    const t = bodyText();
    const ended = ENDED_PHRASES.find((p) => t.includes(p));
    if (ended) return { state: 'ended', detail: ended };
    if (WAITING_PHRASES.some((p) => t.includes(p)) && !findJoinButton()) return { state: 'waiting_admit' };
    if (findJoinButton()) return { state: 'lobby' };
    return { state: 'loading' };
  }

  function findJoinButton() {
    return findButtonByText('Join now', 'Ask to join', 'Join here too', 'Join anyway');
  }

  /** Number of people in the call. Prefer Meet's own people counter; fall back to counting tiles. */
  function participants() {
    for (const el of buttons()) {
      const l = label(el);
      if (/people|participants|show everyone/i.test(l)) {
        const m = text(el).match(/\b(\d{1,4})\b/) || l.match(/\b(\d{1,4})\b/);
        if (m) return { n: Number(m[1]), source: 'badge' };
      }
    }
    const ids = new Set([...document.querySelectorAll('[data-participant-id]')].map((e) => e.getAttribute('data-participant-id')));
    if (ids.size) return { n: ids.size, source: 'tiles' };
    return { n: null, source: null };
  }

  /** Clicks mic/camera off if they're on. Returns true when the mic is confirmed off. */
  function ensureMutedAndCameraOff() {
    const micOn = findByLabelStart(/^turn off microphone/i);
    if (micOn) micOn.click();
    const camOn = findByLabelStart(/^turn off camera/i);
    if (camOn) camOn.click();
    return !findByLabelStart(/^turn off microphone/i);
  }

  function dismissPopups() {
    const b = findButtonByText('Got it', 'Dismiss', 'Close');
    if (b && !/leave/i.test(label(b))) b.click();
  }

  function heartbeat(s, p) {
    lastHeartbeat = Date.now();
    const payload = { code, state: s.state, detail: s.detail || null, participants: p.n, participantsSource: p.source, url: location.href };
    try {
      chrome.runtime.sendMessage({ type: 'heartbeat', payload }, (resp) => {
        if (chrome.runtime.lastError || !resp) return;
        service = resp;
        if (resp.command === 'reload') {
          location.href = `https://meet.google.com/${code}`;
        } else if (resp.command === 'leave') {
          findByLabelStart(/^leave call/i)?.click();
        }
      });
    } catch {
      /* extension reloaded; ignore */
    }
  }

  function loop() {
    const s = detectState();
    const p = s.state === 'in_call' ? participants() : { n: null, source: null };

    if (Date.now() - lastHeartbeat > HEARTBEAT_MS || s.state !== lastState) heartbeat(s, p);
    lastState = s.state;

    if (!service.active || !service.join) return; // only act during a meetRec session for this meeting

    if (s.state === 'lobby') {
      const micOff = ensureMutedAndCameraOff();
      if (micOff && Date.now() - lastJoinClick > JOIN_COOLDOWN_MS) {
        const join = findJoinButton();
        if (join) {
          lastJoinClick = Date.now();
          join.click();
        }
      }
    } else if (s.state === 'in_call') {
      ensureMutedAndCameraOff();
      dismissPopups();
    }
  }

  setInterval(loop, LOOP_MS);
  loop();
})();
