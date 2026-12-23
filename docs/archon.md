# Archon App with video recording on Linux

Date: 2026-12-23 · tested with Archon App 9.7.90, Electron 42.11.16

The [Archon App](https://www.archon.gg/download) (Warcraft Logs, FF Logs, ...)
has an official Linux AppImage, but it says "Recording is currently only
supported on Windows" there. Linuxwolf runs the same app and adds what is
missing: a recorder and game detection.

## Use it

```sh
sudo pacman -S gpu-screen-recorder ffmpeg   # Arch; the Flatpak of gpu-screen-recorder works too
tools/fetch-archon.sh                       # or Install in the Linuxwolf library
runtime/ow-electron/bin/linuxwolf-run ~/.local/share/linuxwolf/apps/archon/9.7.90
```

Quit the AppImage first: both use the same settings folder. Then log in and
turn recording on in Archon's video settings as on Windows. Whether your
account may use video is decided by Archon's server.

Hiding the chat (on by default in Archon) needs a C compiler (`gcc`), because
Linuxwolf builds a small gpu-screen-recorder plugin on first use.

| Variable | Meaning |
|---|---|
| `LINUXWOLF_CAPTURE=auto` | Default: the monitor KWin calls active when recording starts, normally the one with the game. |
| `LINUXWOLF_CAPTURE=DP-1` | Always this monitor. |
| `LINUXWOLF_CAPTURE=portal` | KDE's share dialog, where you can also pick only the game window. Asks once. |
| `LINUXWOLF_RECORDER=x11` | ffmpeg with x264 instead of gpu-screen-recorder, X11 sessions only. |

## Limits

- **The whole monitor is recorded**, not only the game. If you switch to
  another window on that monitor during a pull, it is in the video. Use
  `LINUXWOLF_CAPTURE=portal` to record only the game window.
- The chat is covered by a black box, not by Archon's picture. If the box
  cannot be drawn, recording refuses to start instead of showing the chat.
- Volume of speakers and apps, noise suppression and cropping (ultrawide) are
  not applied. Microphones have volume and push-to-talk.
- Archon's in-game overlay and Overwolf's game events stay off.

## How it works

The Linux and Windows builds share the same main process code. Recording is
behind checks for Windows and Overwolf's Electron, because it comes from the
ow-electron packages `utility` (game detection) and `recorder` (OBS).

- `src/compat/archon.js` opens those checks in memory; the app's preload
  script gets a patched copy in the app's data folder. The installed files are
  not changed.
- `Utility` in `src/overwolf.js` reports games found in `/proc`.
- `src/recorder/` implements the recorder API:
  gpu-screen-recorder → named pipe → ffmpeg, which cuts the stream into
  one-second segments. Old ones are deleted, so the folder is a replay buffer.
  A pull is saved by joining its segments without re-encoding.
- `native/gsr-chat-cover.c` is the plugin for the black box.

## What was tested

Headless, without a GPU:

- The real app starts, all patches match, WoW (a stand-in process) is
  detected when it starts and exits.
- Through the app's own recording functions: replay buffer, a saved pull with
  `metadata.json`, a test recording. These used the x11 fallback.
- gpu-screen-recorder: arguments checked against the source of 6.2.3 and run
  with a stand-in program. The chat plugin was checked on Mesa's software
  OpenGL.

Not tested: gpu-screen-recorder on a real GPU, KDE on Wayland, a real WoW, and
anything behind Archon's login, including the video settings page.
