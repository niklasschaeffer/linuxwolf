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

### Chat overlay

Archon's chat overlay is a picture that hides the game chat in recordings. It
is on by default and works with Archon's picture, and with a custom picture or
colour if your account has that. It needs a C compiler (`gcc`), because
Linuxwolf builds a small gpu-screen-recorder plugin on first use.

To place it, start the game and click "Show preview" in the video settings.
Switch to the game within five seconds; Linuxwolf then takes a picture of the
monitor. Go back to Archon and drag the overlay over the chat. If the game runs
fullscreen with the Linuxwolf Vulkan layer, the picture appears at once. Check
the result with a test recording.

| Variable | Meaning |
|---|---|
| `LINUXWOLF_CAPTURE=auto` | Default: the monitor chosen in Archon, otherwise the one the game's window is on. The recording follows the game to another monitor. |
| `LINUXWOLF_CAPTURE=DP-1` | Always this monitor. |
| `LINUXWOLF_CAPTURE=portal` | KDE's share dialog, where you can also pick only the game window. Asks once. |
| `LINUXWOLF_RECORDER=x11` | ffmpeg with x264 instead of gpu-screen-recorder, X11 sessions only. |

## Limits

- **The whole monitor is recorded**, not only the game. If another window
  covers the game during a pull, it is in the video. Use
  `LINUXWOLF_CAPTURE=portal` to record only the game window.
- If the chat overlay cannot be drawn, recording refuses to start instead of
  showing the chat. If only its picture is missing (no network), a plain box
  hides the chat. See-through parts of a custom picture are black, unlike on
  Windows.
- The scene preview is a still picture, not live video.
- Volume of speakers and apps, noise suppression and cropping (ultrawide) are
  not applied. The preview shows the uncropped picture too, so the overlay's
  position matches. Microphones have volume and push-to-talk.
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
  A pull is saved by joining its segments without re-encoding. Archon waits
  30 seconds for that, so the segments are pieces of one stream that ffmpeg
  opens once, not files it has to analyse one by one.
- `src/recorder/game-output.js` runs a small script in KWin that reports which
  monitor the game's window is on (over D-Bus, `src/dbus.js`).
- `src/recorder/chat-overlay.js` turns the overlay into a box and a raw picture;
  `native/gsr-chat-cover.c` is the plugin that paints them.
- `src/recorder/preview.js` and `preview-page.js` feed Archon's scene preview.

## What was tested

Headless, without a GPU:

- The real app starts, all patches match, WoW (a stand-in process) is
  detected when it starts and exits.
- Through the app's own recording functions: replay buffer, a saved pull with
  `metadata.json`, a test recording. These used the x11 fallback.
- gpu-screen-recorder: arguments checked against the source of 6.2.3 and run
  with a stand-in program. The chat plugin was checked on Mesa's software
  OpenGL, with a picture and with a video narrower than the output size.
- The chat overlay with Archon's picture in a saved pull, and the preview's
  picture, both in the real app with the x11 fallback.

Not tested: gpu-screen-recorder on a real GPU, KDE on Wayland, a real WoW, and
anything behind Archon's login, including the video settings page.
