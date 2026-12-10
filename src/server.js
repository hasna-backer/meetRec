// meetRec service: scheduler + control panel + endpoint for the Chrome extension. No dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  ROOT, LOGS_DIR, loadConfig, saveConfig, loadState, saveState, expandHome,
  todayStr, atTime, effectiveUrl, meetingCode,
} from './config.js';
import { Session } from './session.js';

let cfg = loadConfig();
let state = loadState();
let session = null;
const MIN = 60_000;

if (cfg.panelPassword === 'changeme') {
  console.warn('WARNING: panelPassword is still "changeme" — set a real password in config.json');
}

// ---------------- scheduler ----------------
function startSession(reason, url = effectiveUrl(cfg, state)) {
  if (session) return { ok: false, error: 'a session is already running' };
  session = new Session({ cfg, url, reason });
  session.on('end', (summary) => {
    state.history = [{ date: todayStr(), ...summary, endedAt: new Date() }, ...(state.history || [])].slice(0, 30);
    saveState(state);
    session = null;
    cleanupOldRecordings();
  });
  if (reason === 'schedule') {
    state.lastAutoRunDate = todayStr();
    saveState(state);
  }
  session.start();
  return { ok: true };
}

function schedulerTick() {
  if (session || !cfg.enabled) return;
  const now = new Date();
  if (!cfg.days.includes(now.getDay())) return;
  if (state.lastAutoRunDate === todayStr()) return;
  const joinAt = atTime(cfg.startTime).getTime() - cfg.joinEarlyMinutes * MIN;
  const lastChance = atTime(cfg.classEndTime).getTime() - 15 * MIN; // e.g. PC was off and came back late
  if (now.getTime() >= joinAt && now.getTime() < lastChance) startSession('schedule');
}
setInterval(schedulerTick, 15_000);
setTimeout(schedulerTick, 3000);

function cleanupOldRecordings() {
  const days = Number(cfg.keepRecordingsDays) || 0;
  if (days <= 0) return;
  const cutoff = Date.now() - days * 24 * 60 * MIN;
  for (const r of listRecordings()) {
    if (r.mtime < cutoff) fs.rmSync(path.join(recDir(), r.name), { force: true });
  }
}

// ---------------- helpers ----------------
const recDir = () => expandHome(cfg.recordingsDir);

function listRecordings() {
  const dir = recDir();
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => /\.(mp4|mkv)$/.test(f))
    .map((f) => {
      const st = fs.statSync(path.join(dir, f));
      return { name: f, size: st.size, mtime: st.mtimeMs };
    })
    .sort((a, b) => b.mtime - a.mtime);
}

function nextRun() {
  if (!cfg.enabled) return null;
  for (let i = 0; i < 8; i++) {
    const d = new Date();
    d.setDate(d.getDate() + i);
    if (!cfg.days.includes(d.getDay())) continue;
    if (i === 0 && (state.lastAutoRunDate === todayStr() || Date.now() > atTime(cfg.classEndTime).getTime() - 15 * MIN)) continue;
    return new Date(atTime(cfg.startTime, d).getTime() - cfg.joinEarlyMinutes * MIN);
  }
  return null;
}

function json(res, code, data) {
  res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 1e5) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch { resolve({}); } });
  });
}

function isLoopback(req) {
  const a = req.socket.remoteAddress || '';
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1';
}

function authorized(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Basic ')) return false;
  const pass = Buffer.from(h.slice(6), 'base64').toString().split(':').slice(1).join(':');
  const a = Buffer.from(pass);
  const b = Buffer.from(String(cfg.panelPassword));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function sendFile(req, res, file, type) {
  const st = fs.statSync(file);
  const range = req.headers.range && /bytes=(\d*)-(\d*)/.exec(req.headers.range);
  const headers = { 'content-type': type, 'accept-ranges': 'bytes' };
  if (type !== 'text/html') headers['content-disposition'] = `inline; filename="${path.basename(file)}"`;
  if (range) {
    const start = range[1] ? Number(range[1]) : st.size - Number(range[2]);
    const end = range[1] && range[2] ? Math.min(Number(range[2]), st.size - 1) : st.size - 1;
    if (start > end || start >= st.size) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': st.size });
  fs.createReadStream(file).pipe(res);
}

// ---------------- routes ----------------
const SETTABLE = ['meetUrl', 'startTime', 'classEndTime', 'hardStopTime', 'joinEarlyMinutes', 'days', 'enabled', 'keepRecordingsDays'];

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  // --- extension endpoint: loopback only, no password (the extension runs on this machine) ---
  if (p === '/api/ext/heartbeat') {
    if (!isLoopback(req)) return json(res, 403, { error: 'loopback only' });
    if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
    const hb = await readBody(req);
    if (!session) return json(res, 200, { active: false });
    return json(res, 200, session.onHeartbeat(hb));
  }

  // --- everything else needs the panel password ---
  if (!authorized(req)) {
    res.writeHead(401, { 'www-authenticate': 'Basic realm="meetRec"' });
    return res.end('password required');
  }

  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    return sendFile(req, res, path.join(ROOT, 'public', 'index.html'), 'text/html');
  }

  if (req.method === 'GET' && p === '/api/status') {
    const today = effectiveUrl(cfg, state);
    return json(res, 200, {
      now: new Date(),
      config: Object.fromEntries(SETTABLE.map((k) => [k, cfg[k]])),
      todayUrl: today,
      todayOverride: state.override?.date === todayStr() ? state.override.url : null,
      nextRun: nextRun(),
      session: session ? session.summary() : null,
      history: (state.history || []).slice(0, 10),
      recordings: listRecordings().slice(0, 60),
    });
  }

  if (req.method === 'POST' && p === '/api/config') {
    const body = await readBody(req);
    if (body.meetUrl !== undefined && !meetingCode(body.meetUrl)) return json(res, 400, { error: 'not a meet.google.com link' });
    for (const k of SETTABLE) if (body[k] !== undefined) cfg[k] = body[k];
    saveConfig(cfg);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/override') {
    const body = await readBody(req);
    if (!body.url) {
      state.override = null;
    } else {
      if (!meetingCode(body.url)) return json(res, 400, { error: 'not a meet.google.com link' });
      state.override = { date: todayStr(), url: body.url.trim() };
    }
    saveState(state);
    return json(res, 200, { ok: true, note: session ? 'A session is already running with the old link — Stop and Start now to switch.' : undefined });
  }

  if (req.method === 'POST' && p === '/api/start') {
    const r = startSession('manual');
    return json(res, r.ok ? 200 : 409, r);
  }

  if (req.method === 'POST' && p === '/api/stop') {
    if (!session) return json(res, 409, { error: 'nothing running' });
    session.stop('stopped from the control panel');
    return json(res, 200, { ok: true });
  }

  if (req.method === 'POST' && p === '/api/skip-today') {
    state.lastAutoRunDate = todayStr();
    saveState(state);
    return json(res, 200, { ok: true });
  }

  if (req.method === 'GET' && p === '/api/log') {
    const f = path.join(LOGS_DIR, `${todayStr()}.log`);
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split('\n').slice(-200).join('\n') : '(no log yet today)');
  }

  if (req.method === 'GET' && p.startsWith('/recordings/')) {
    const name = path.basename(decodeURIComponent(p.slice('/recordings/'.length)));
    const file = path.join(recDir(), name);
    if (!/\.(mp4|mkv)$/.test(name) || !fs.existsSync(file)) return json(res, 404, { error: 'not found' });
    return sendFile(req, res, file, name.endsWith('.mp4') ? 'video/mp4' : 'video/x-matroska');
  }

  json(res, 404, { error: 'not found' });
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    console.error(e);
    if (!res.headersSent) json(res, 500, { error: String(e.message || e) });
  });
});
server.listen(cfg.panelPort, cfg.panelHost, () => {
  console.log(`meetRec panel on http://${cfg.panelHost}:${cfg.panelPort}  (next run: ${nextRun()?.toLocaleString() ?? 'disabled'})`);
});

async function shutdown() {
  if (session) await session.stop('service shutting down');
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
