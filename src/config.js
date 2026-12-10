// Loads/saves config.json (settings) and state.json (runtime state such as today's link override).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = path.join(ROOT, 'config.json');
const EXAMPLE_PATH = path.join(ROOT, 'config.example.json');
const STATE_PATH = path.join(ROOT, 'state.json');
export const LOGS_DIR = path.join(ROOT, 'logs');

export function expandHome(p) {
  if (!p) return p;
  return p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p;
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

export function loadConfig() {
  const defaults = readJson(EXAMPLE_PATH, {});
  if (!fs.existsSync(CONFIG_PATH)) writeJsonAtomic(CONFIG_PATH, defaults);
  const cfg = { ...defaults, ...readJson(CONFIG_PATH, {}) };
  cfg.video = { ...defaults.video, ...(cfg.video || {}) };
  return cfg;
}

export function saveConfig(cfg) {
  writeJsonAtomic(CONFIG_PATH, cfg);
}

export function loadState() {
  return readJson(STATE_PATH, { override: null, lastAutoRunDate: null, history: [] });
}

export function saveState(state) {
  writeJsonAtomic(STATE_PATH, state);
}

// ---- time helpers (local time of the machine) ----
export function todayStr(d = new Date()) {
  return d.toLocaleDateString('en-CA'); // YYYY-MM-DD
}

export function atTime(hhmm, base = new Date()) {
  const [h, m] = String(hhmm).split(':').map(Number);
  const d = new Date(base);
  d.setHours(h, m || 0, 0, 0);
  return d;
}

export function meetingCode(url) {
  const m = String(url || '').match(/meet\.google\.com\/([a-z]{3}-[a-z]{4}-[a-z]{3})/i);
  return m ? m[1].toLowerCase() : null;
}

/** The link to use today: today's override if set, otherwise the default from config. */
export function effectiveUrl(cfg, state) {
  if (state.override && state.override.date === todayStr() && state.override.url) return state.override.url;
  return cfg.meetUrl;
}
