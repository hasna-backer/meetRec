# meetRec

A PC at home joins your nightly Google Meet class as **you** and records it to an MP4, while you're at work.

## Why it doesn't show up as a bot
Puppeteer, Playwright and Selenium start Chrome in a controlled mode: `--enable-automation`, `navigator.webdriver = true`, often headless, with a fresh profile. Google can see all of that.

meetRec uses **no browser automation**:

- It starts your normal **Google Chrome** with normal flags, on the normal desktop, using a profile **you signed into by hand**.
- A small extension that you install once in that profile turns your mic and camera **off**, then clicks **Join now** (or **Ask to join**). It does nothing unless meetRec has a session running for that exact meeting. It never joins with the mic on.
- **ffmpeg** records the screen and the meeting audio. The audio goes to a silent virtual speaker, so nothing plays out loud at home.

To Meet, this is the same as you opening the link on that PC.

> The recording is a local screen recording for your own study. Meet doesn't show a recording badge for it. Don't share it, and check that your institution is OK with this.

## How it runs
```
service (always on) ── 18:58 ──► opens Chrome on the Meet link ──► extension: mic/cam off → Join
                                 starts ffmpeg (screen + audio → ~/MeetRecordings/YYYY-MM-DD_class.mkv)
                      stops when: the class ends / everyone left for 3 min / 21:50 hard stop
                      → leaves the call, closes Chrome, saves YYYY-MM-DD_class.mp4
phone (Tailscale) ──► http://<pc>:8787   status · change today's link · Start/Stop · download recordings
```
Built-in recovery:

- If you're not in the call after 10 minutes, it reloads the page and tries again, until 45 minutes after the start time.
- If you drop out early, it rejoins, up to 5 times.
- If Chrome crashes, it relaunches it.
- If ffmpeg crashes, it starts a new part file.
- If the PC was off at 7 PM, it still joins when it comes back, up to 9:15 PM.

## Setup (Ubuntu PC at home)
1. Copy this folder to the PC, for example `~/meetRec`, using git, a USB stick or `rsync`.
2. `cd ~/meetRec && ./install.sh`. It installs ffmpeg, Node and Chrome. It switches to Xorg, turns on auto-login and turns off sleep and the lock screen. It prints a panel password and sets up the background service.
3. `sudo reboot`.
4. `./open-profile.sh`. Then:
   - Sign in to Google with your class account.
   - Go to `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and choose the `extension` folder.
   - Open the class link once, click **Allow** for mic and camera, then close Chrome.
5. Install **Tailscale** on the PC and on your phone. Then open `http://<pc-name>:8787` on your phone. Don't port-forward this port on your router.
6. **Test it.** From your phone, start a Meet with a *different* account. Paste that link under **Today's link**, press **Start now**, and join from your phone. Check that you show up normally in the people list, then leave. A recording should appear within about a minute.

### Settings
You can change everything from the panel, or in `config.json`:

| key | default | meaning |
|---|---|---|
| `meetUrl` | placeholder | your class link: set it under **Schedule** in the panel, or in `config.json` |
| `startTime` / `classEndTime` / `hardStopTime` | 19:00 / 21:30 / 21:50 | the schedule |
| `joinEarlyMinutes` | 2 | how early it joins |
| `days` | all | 0 = Sunday … 6 = Saturday |
| `keepRecordingsDays` | 0 | delete recordings older than N days (0 = keep everything) |
| `video.framerate` / `video.crf` | 15 / 28 | file size versus quality (about 0.5–1 GB per class) |
| `panelPort` | 8787 | if you change it, also change it in `extension/background.js` |

If the link changes, paste the new one under **Today's link**. It applies to today only. To change it for good, edit the default link under **Schedule**.

## Troubleshooting
- **Watch the logs:** `journalctl --user -u meetrec -f`, or the **Today's log** box in the panel. Files are in `logs/`.
- **"no heartbeat from the extension":** the extension isn't installed in the meetRec profile. Redo step 4.
- **Black video:** you're on Wayland. `echo $XDG_SESSION_TYPE` must say `x11`. Re-run `install.sh` and reboot.
- **No sound:** check `pactl list short sinks`. During a session it should list `meetrec`.
- **Google asks you to sign in again:** run `./open-profile.sh` and sign in. Always use this script, so the same profile and flags are used.
- **Meet changed its buttons:** the selectors are near the top of `extension/content.js`. After editing, reload the extension on `chrome://extensions`.

## Developing on a Mac
Run `npm start`, then open http://127.0.0.1:8787. The browser asks for a login: use any username and the password from `config.json`. Load `extension/` unpacked in the `~/.config/meetrec-chrome` Chrome profile. On macOS, recording is skipped unless `recordOnMac` is set, so you can test the join flow without recording.
