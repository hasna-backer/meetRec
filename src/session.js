// One class session: open Chrome on the Meet link, record screen + meeting audio, stop at the end.
//
// Chrome is launched exactly as a person would launch it: the real Google Chrome binary, a normal
// profile you signed into by hand, no automation / remote-debugging flags. The meetrec extension
// (installed once in that profile) does the clicking and reports what it sees via heartbeats.
import { spawn, execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { LOGS_DIR, expandHome, atTime, todayStr, meetingCode } from './config.js';

const run = promisify(execFile);
const IS_LINUX = process.platform === 'linux';
const IS_MAC = process.platform === 'darwin';
const SINK = 'meetrec';
const MIN = 60_000;

function findChrome(cfg) {
  if (cfg.chromePath) return cfg.chromePath;
  if (IS_MAC) return '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  for (const p of ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']) {
    if (fs.existsSync(p)) return p;
  }
  return 'google-chrome';
}

function uniqueFile(dir, base, ext) {
  let p = path.join(dir, `${base}${ext}`);
  for (let i = 2; fs.existsSync(p) || fs.existsSync(p.replace(/\.mkv$/, '.mp4')); i++) {
    p = path.join(dir, `${base}-${i}${ext}`);
  }
  return p;
}

export class Session extends EventEmitter {
  constructor({ cfg, url, reason }) {
    super();
    this.cfg = cfg;
    this.url = url;
    this.code = meetingCode(url);
    this.reason = reason; // 'schedule' | 'manual'
    this.startedAt = new Date();
    this.status = 'starting'; // starting | joining | waiting_admit | in_call | stopping | done | failed
    this.detail = '';
    this.ext = null; // last heartbeat from the extension
    this.pendingCommand = null; // 'reload' | 'leave' (sent to the extension on its next heartbeat)
    this.everInCall = false;
    this.seenOthers = false;
    this.aloneSince = null;
    this.lastJoinAttemptAt = Date.now();
    this.rejoins = 0;
    this.chromeRelaunches = 0;
    this.chromeLaunchedAt = 0;
    this.ffmpeg = null;
    this.outFile = null;
    this.finalFile = null;
    this.prevSink = null;
    this.sinkModule = null;
    this.timer = null;

    // When to stop: today's hard stop, or 3 hours from now for a manual start late in the day.
    const hard = atTime(cfg.hardStopTime);
    this.hardStopAt = hard - Date.now() > 30 * MIN ? hard : new Date(Date.now() + 180 * MIN);
    const classStart = atTime(cfg.startTime);
    this.classStartAt = classStart > this.startedAt ? classStart : this.startedAt;
    this.classEndAt = atTime(cfg.classEndTime);
    if (this.classEndAt < this.classStartAt) this.classEndAt = new Date(this.classStartAt.getTime() + 150 * MIN);
    this.giveUpAt = new Date(this.classStartAt.getTime() + cfg.giveUpJoiningAfterMinutes * MIN);

    fs.mkdirSync(LOGS_DIR, { recursive: true });
    this.logFile = path.join(LOGS_DIR, `${todayStr()}.log`);
  }

  log(msg) {
    const line = `[${new Date().toLocaleTimeString('en-GB')}] ${msg}`;
    console.log(line);
    fs.appendFileSync(this.logFile, line + '\n');
  }

  setStatus(status, detail = '') {
    if (status !== this.status || detail !== this.detail) {
      this.status = status;
      this.detail = detail;
      this.log(`status: ${status}${detail ? ` (${detail})` : ''}`);
      this.emit('status');
    }
  }

  summary() {
    return {
      url: this.url,
      reason: this.reason,
      status: this.status,
      detail: this.detail,
      startedAt: this.startedAt,
      hardStopAt: this.hardStopAt,
      recording: !!this.ffmpeg,
      file: this.finalFile || this.outFile ? path.basename(this.finalFile || this.outFile) : null,
      participants: this.ext?.participants ?? null,
      extSeenAgoSec: this.ext ? Math.round((Date.now() - this.ext.at) / 1000) : null,
      rejoins: this.rejoins,
    };
  }

  async start() {
    this.log(`=== session start (${this.reason}) url=${this.url} hardStop=${this.hardStopAt.toLocaleTimeString('en-GB')}`);
    if (!this.code) {
      this.setStatus('failed', 'not a valid meet.google.com link');
      return this.finish();
    }
    try {
      await this.setupAudio();
      await this.closeChrome(); // make sure the profile isn't already open
      this.launchChrome();
      this.startRecording();
      this.setStatus('joining');
    } catch (e) {
      this.log(`start error: ${e.stack || e}`);
      this.setStatus('failed', String(e.message || e));
      return this.cleanup().then(() => this.finish());
    }
    this.timer = setInterval(() => this.tick().catch((e) => this.log(`tick error: ${e.stack || e}`)), 5000);
  }

  // ---------- audio: route Chrome into a silent virtual sink and record its monitor ----------
  async setupAudio() {
    if (!IS_LINUX) return;
    try {
      this.prevSink = (await run('pactl', ['get-default-sink'])).stdout.trim();
      const sinks = (await run('pactl', ['list', 'short', 'sinks'])).stdout;
      if (!sinks.split('\n').some((l) => l.split('\t')[1] === SINK)) {
        const { stdout } = await run('pactl', [
          'load-module', 'module-null-sink', `sink_name=${SINK}`, 'sink_properties=device.description=MeetRec',
        ]);
        this.sinkModule = stdout.trim();
      }
      await run('pactl', ['set-default-sink', SINK]);
      this.log(`audio: default sink ${this.prevSink} -> ${SINK}`);
    } catch (e) {
      this.log(`audio setup failed (recording will have no sound): ${e.message}`);
    }
  }

  async restoreAudio() {
    if (!IS_LINUX) return;
    try {
      if (this.prevSink && this.prevSink !== SINK) await run('pactl', ['set-default-sink', this.prevSink]);
      if (this.sinkModule) await run('pactl', ['unload-module', this.sinkModule]);
    } catch (e) {
      this.log(`audio restore failed: ${e.message}`);
    }
  }

  // ---------- chrome ----------
  launchChrome() {
    const profile = expandHome(this.cfg.chromeProfileDir);
    fs.mkdirSync(profile, { recursive: true });
    const args = [
      `--user-data-dir=${profile}`,
      '--no-first-run',
      '--no-default-browser-check',
      // With auto-login the GNOME keyring stays locked and Chrome would pop an "Unlock keyring" dialog.
      // open-profile.sh uses the same flag, so the sign-in cookies stay readable.
      ...(IS_LINUX ? ['--password-store=basic'] : []),
      this.cfg.chromeWindow === 'fullscreen' ? '--start-fullscreen' : '--start-maximized',
      '--new-window',
      this.url,
    ];
    const env = { ...process.env, DISPLAY: process.env.DISPLAY || ':0' };
    if (IS_LINUX) env.PULSE_SINK = SINK; // belt and braces: Chrome's audio goes to the virtual sink
    const chrome = spawn(findChrome(this.cfg), args, { env, detached: true, stdio: 'ignore' });
    chrome.on('error', (e) => this.log(`chrome failed to start: ${e.message}`));
    chrome.unref();
    this.chromeLaunchedAt = Date.now();
    this.log('chrome launched');
  }

  async closeChrome() {
    const profile = expandHome(this.cfg.chromeProfileDir);
    try {
      await run('pkill', ['-TERM', '-f', `--user-data-dir=${profile}`]);
      await new Promise((r) => setTimeout(r, 3000));
      await run('pkill', ['-KILL', '-f', `--user-data-dir=${profile}`]).catch(() => {});
    } catch {
      /* not running */
    }
  }

  // ---------- recording ----------
  startRecording() {
    if (IS_MAC && !this.cfg.recordOnMac) {
      this.log('recording skipped on macOS (dev mode); set "recordOnMac": true to try avfoundation capture');
      return;
    }
    const dir = expandHome(this.cfg.recordingsDir);
    fs.mkdirSync(dir, { recursive: true });
    this.outFile = uniqueFile(dir, `${todayStr()}_class`, '.mkv');
    const v = this.cfg.video;
    let input;
    if (IS_LINUX) {
      input = [
        '-thread_queue_size', '1024', '-f', 'x11grab', '-draw_mouse', '0', '-framerate', String(v.framerate),
        '-i', process.env.DISPLAY || ':0',
        '-thread_queue_size', '1024', '-f', 'pulse', '-i', `${SINK}.monitor`,
      ];
    } else {
      // macOS (testing): screen via avfoundation; audio only if a loopback device such as "BlackHole 2ch" is set.
      const audio = this.cfg.macAudioDevice || 'none';
      input = [
        '-f', 'avfoundation', '-pixel_format', 'uyvy422', '-capture_cursor', '0', '-framerate', String(v.framerate),
        '-i', `${this.cfg.macScreenDevice || 'Capture screen 0'}:${audio}`,
      ];
    }
    const args = [
      '-hide_banner', '-loglevel', 'warning', '-y',
      ...input,
      '-c:v', 'libx264', '-preset', v.preset, '-crf', String(v.crf), '-pix_fmt', 'yuv420p',
      '-vf', "scale='min(1920,iw)':-2",
      '-c:a', 'aac', '-b:a', '128k',
      this.outFile,
    ];
    const ffLog = fs.openSync(path.join(LOGS_DIR, `${todayStr()}-ffmpeg.log`), 'a');
    this.ffmpeg = spawn('ffmpeg', args, { stdio: ['pipe', ffLog, ffLog] });
    this.ffmpeg.on('exit', (code, sig) => {
      this.log(`ffmpeg exited code=${code} signal=${sig}`);
      const unexpected = this.status !== 'stopping' && this.status !== 'done' && this.status !== 'failed';
      this.ffmpeg = null;
      if (unexpected) {
        // Recorder crashed: start a new part so we lose as little as possible.
        this.log('ffmpeg stopped unexpectedly; starting a new part in 5s');
        setTimeout(() => this.status !== 'stopping' && this.startRecording(), 5000);
      }
    });
    this.log(`recording -> ${this.outFile}`);
  }

  async stopRecording() {
    const ff = this.ffmpeg;
    if (!ff) return;
    const exited = new Promise((r) => ff.once('exit', r));
    try { ff.stdin.write('q'); ff.stdin.end(); } catch { /* ignore */ }
    const t1 = setTimeout(() => ff.kill('SIGINT'), 20_000);
    const t2 = setTimeout(() => ff.kill('SIGKILL'), 40_000);
    await exited;
    clearTimeout(t1); clearTimeout(t2);
  }

  async remuxAll() {
    // Convert every .mkv part from this session into a seekable .mp4.
    if (!this.outFile) return;
    const dir = path.dirname(this.outFile);
    const prefix = `${todayStr()}_class`;
    for (const f of fs.readdirSync(dir).filter((f) => f.startsWith(prefix) && f.endsWith('.mkv'))) {
      const mkv = path.join(dir, f);
      const mp4 = mkv.replace(/\.mkv$/, '.mp4');
      try {
        await run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-i', mkv, '-c', 'copy', '-movflags', '+faststart', mp4]);
        fs.unlinkSync(mkv);
        this.finalFile = mp4;
        this.log(`saved ${mp4}`);
      } catch (e) {
        this.log(`remux failed for ${mkv} (kept .mkv, it still plays in VLC): ${e.message}`);
        this.finalFile = mkv;
      }
    }
  }

  // ---------- heartbeats from the extension ----------
  /** Called by the server for every extension heartbeat. Returns what the extension should do. */
  onHeartbeat(hb) {
    if (hb.code !== this.code) return { active: false };
    this.ext = { ...hb, at: Date.now() };
    if (['stopping', 'done', 'failed'].includes(this.status)) {
      return { active: true, join: false, command: 'leave' };
    }
    switch (hb.state) {
      case 'lobby':
        this.setStatus('joining', 'on the join screen');
        break;
      case 'waiting_admit':
        this.setStatus('waiting_admit', 'asked to join, waiting for the host to admit');
        break;
      case 'in_call':
        if (!this.everInCall) this.log('joined the call');
        this.everInCall = true;
        if (hb.participants > 1) this.seenOthers = true;
        this.setStatus('in_call', hb.participants != null ? `${hb.participants} in call` : '');
        break;
      case 'ended':
        this.handleEnded(hb.detail || 'meeting screen says the call ended');
        break;
      default:
        break;
    }
    const command = this.pendingCommand;
    this.pendingCommand = null;
    return { active: true, join: true, command };
  }

  handleEnded(why) {
    if (this.status === 'stopping') return;
    // Already rejoining (the "ended" screen is still showing until the page reloads).
    if (this.status === 'joining' && Date.now() - this.lastJoinAttemptAt < MIN) return;
    const nearEnd = Date.now() >= this.classEndAt.getTime() - 20 * MIN;
    if (this.everInCall && nearEnd) {
      this.stop(`class over: ${why}`);
    } else if (this.rejoins < this.cfg.maxRejoins && Date.now() < this.hardStopAt.getTime()) {
      this.rejoins++;
      this.log(`out of the call early (${why}); rejoining (${this.rejoins}/${this.cfg.maxRejoins})`);
      this.pendingCommand = 'reload';
      this.lastJoinAttemptAt = Date.now();
      this.setStatus('joining', `rejoining after: ${why}`);
    } else {
      this.stop(`left the call: ${why}`);
    }
  }

  // ---------- periodic checks ----------
  async tick() {
    if (this.status === 'stopping' || this.status === 'done' || this.status === 'failed') return;
    const now = Date.now();

    if (now >= this.hardStopAt.getTime()) return this.stop('hard stop time reached');

    // Extension silent for 2 minutes → Chrome probably crashed or the page is stuck: relaunch.
    const lastSeen = this.ext ? this.ext.at : this.chromeLaunchedAt;
    if (now - lastSeen > 2 * MIN && now - this.chromeLaunchedAt > 2 * MIN) {
      if (this.chromeRelaunches >= 5) return this.stop('Chrome/extension not responding');
      this.chromeRelaunches++;
      this.log(`no heartbeat from the extension for 2 min — relaunching Chrome (${this.chromeRelaunches}/5)`);
      if (!this.ext) this.log('hint: is the meetrec extension installed in the meetrec Chrome profile? See README.');
      await this.closeChrome();
      this.launchChrome();
      return;
    }

    const inCall = this.ext?.state === 'in_call' && now - this.ext.at < MIN;
    if (!inCall) {
      this.aloneSince = null;
      if (!this.everInCall && now > this.giveUpAt.getTime()) return this.stop('could not get into the call');
      if (now - this.lastJoinAttemptAt > this.cfg.joinRetryMinutes * MIN) {
        this.log('not in the call yet — reloading the Meet page to try again');
        this.pendingCommand = 'reload';
        this.lastJoinAttemptAt = now;
      }
      return;
    }

    // In the call: stop when everyone else has left.
    const n = this.ext.participants;
    if (n == null) return;
    if (n > 1) {
      this.seenOthers = true;
      this.aloneSince = null;
      return;
    }
    // Only trust "alone" if the count came from Meet's people counter, or the class is nearly over.
    const reliable = this.ext.participantsSource === 'badge' || now >= this.classEndAt.getTime() - 20 * MIN;
    const afterStart = now >= this.classStartAt.getTime() + 15 * MIN;
    if (this.seenOthers && reliable && afterStart) {
      this.aloneSince ??= now;
      if (now - this.aloneSince >= this.cfg.aloneStopMinutes * MIN) return this.stop('everyone else left the call');
    } else {
      this.aloneSince = null;
    }
  }

  // ---------- stopping ----------
  async stop(why) {
    if (['stopping', 'done', 'failed'].includes(this.status)) return;
    this.setStatus('stopping', why);
    clearInterval(this.timer);
    // Leave the call politely first (the extension clicks "Leave call" on its next heartbeat).
    this.pendingCommand = 'leave';
    await new Promise((r) => setTimeout(r, 12_000));
    await this.cleanup();
    this.setStatus(this.finalFile || IS_MAC ? 'done' : 'failed', why);
    this.finish();
  }

  async cleanup() {
    await this.stopRecording();
    await this.closeChrome();
    await this.restoreAudio();
    await this.remuxAll();
  }

  finish() {
    this.log(`=== session end: ${this.status} ${this.detail}`);
    this.emit('end', this.summary());
  }
}
