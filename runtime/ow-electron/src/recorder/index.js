'use strict';
// ow-electron's `recorder` package (app.overwolf.packages.recorder) on Linux.
//
// Overwolf's recorder is OBS with Windows capture hooks. This one keeps the
// same API (IOverwolfRecordingApi) and records with gpu-screen-recorder; see
// backend.js for the capture and buffer.js for the replay buffer. The OBS
// scene the app describes is reduced to what the capture can do: picture size,
// frame rate, cursor, encoder and quality, audio sources per track, and the
// overlay that hides the chat (chat-overlay.js).

const path = require('path');
const { EventEmitter } = require('events');
const log = require('../log');
const proc = require('../proc');
const backends = require('./backend');
const { Capture } = require('./buffer');
const { coverFromSources, renderCover } = require('./chat-overlay');
const { GameOutput } = require('./game-output');
const { Mics } = require('./mic');
const preview = require('./preview');
const { which, sleep } = require('./util');

const EXT = '.mp4';
const withExt = (file) => (file.toLowerCase().endsWith(EXT) ? file : file + EXT);

class Recorder extends EventEmitter {
  /**
   * notify(title, text): shows the user a message outside the app.
   * games(): the app's games that are running, [{ pid, exe, title }].
   */
  constructor({ notify = () => {}, isGameRunning, games = () => [] } = {}) {
    super();
    this.options = {};
    this.version = 'linuxwolf';
    this.ffmpegPath = which('ffmpeg') || 'ffmpeg';
    this.ffprobePath = which('ffprobe') || 'ffprobe';
    this.binFolderPath = path.dirname(this.ffmpegPath);
    this.notify = notify;
    this.games = games;
    this.previewSource = null; // what the app's scene preview shows
    this.isGameRunning = isGameRunning || ((exe) => proc.scanAll().some((p) => p.exe.toLowerCase() === exe.toLowerCase()));
    this.replay = null; // { capture, mics }
    this.recording = null; // { capture, mics, pin, filePath, listener }
    this.volumes = new Map(); // microphone volumes the app set while recording
    this.live = new Set(); // everything to kill when the app quits
  }

  async backend() {
    const b = await backends.detect();
    if (!b.kind) {
      if (this.lastError !== b.error) this.notify('Video recording is not available', b.error);
      this.lastError = b.error;
    }
    return b;
  }

  async queryInformation() {
    const b = await this.backend();
    if (b.kind && !(this.encoderCache?.length)) this.encoderCache = await backends.encoders(b);
    const encoders = b.kind ? this.encoderCache : [backends.SOFTWARE];
    const [devices, monitors] = b.kind ? await Promise.all([backends.audioDevices(b), backends.monitors(b)]) : [[], []];
    const pick = (type) => devices.filter((d) => d.type === type);
    return {
      audio: { inputDevices: pick('input'), outputDevices: pick('output'), encoders: [{ type: 'ffmpeg_aac', name: 'AAC', codec: 'aac' }], defaultEncoder: 'ffmpeg_aac' },
      video: { encoders: encoders.map((type) => ({ type, name: type })), adapters: [], defaultEncoder: encoders[0] || backends.SOFTWARE },
      monitors: monitors.map((m, i) => ({
        adapterIndex: 0, id: m.name, altId: m.name, friendlyName: m.name, displayIndex: i, isPrimary: i === 0, attachedToDesktop: true, dpi: 96, refreshRate: 60,
        rect: { top: 0, left: 0, width: m.width, height: m.height },
      })),
      xboxDVR: { enabled: false, appCaptureEnabled: false, gameDVREnabled: false },
    };
  }

  async isActive() { return Boolean(this.replay || this.recording); }
  async isRecordingActive() { return Boolean(this.recording); }
  async isReplayActive() { return Boolean(this.replay); }
  async registerGames() {}

  /** The running games with this exe, for finding their window. */
  gameWindows(exe) {
    const games = this.games();
    return games.filter((g) => !exe || g.exe.toLowerCase() === exe.toLowerCase());
  }

  /** The monitor the game's window is on, or null. */
  async findGame(exe) {
    const games = this.gameWindows(exe);
    if (!games.length) return null;
    const g = new GameOutput(games);
    await g.start();
    const name = await g.get(2500);
    g.stop();
    return name;
  }

  /**
   * Start capturing with the app's OBS-style settings. `target` fixes the
   * monitor; `quiet` leaves telling the user about a failure to the caller.
   */
  async open(root, keepMs, settings, gameExit, { target = null, quiet = false } = {}) {
    const b = await this.backend();
    if (!b.kind) throw new Error(b.error);
    const { videoSettings: video, audioSettings: audio = {}, videoEncoderSettings: encoder = {}, sources = [] } = settings;
    const game = sources.find((s) => s.name === 'game')?.properties || {};
    const exe = game.gameProcess || game.executable;
    const mics = new Mics();
    const session = { mics, target: 'screen', auto: false };
    this.live.add(session);
    session.capture = new Capture({
      root,
      keepMs,
      ffmpeg: this.ffmpegPath,
      command: async (fifo) => {
        const inputs = await mics.open((audio.inputs || []).map((i) => ({ ...i, volume: this.volumes.get(i.name) ?? i.volume })));
        const apps = (audio.applications || []).map((a) => ({ ...a, id: `app:${a.name}` }));
        const others = [...(audio.outputs || []), ...apps].filter((s) => s.volume !== 0);
        if (others.some((s) => s.volume !== undefined && s.volume !== 1)) log('[recorder] the volume of speakers and apps is recorded unchanged');
        if (target) session.target = target;
        else if (b.kind === 'gsr') {
          // The game's window can take a moment to appear. Apps wait 10 s for
          // the start, so not too long; followGame() corrects it later.
          Object.assign(session, await backends.captureTarget(b, { monitorId: game.monitorId, gameOutput: () => this.findGame(exe) }));
        }
        const o = {
          width: video.outputWidth || video.baseWidth,
          height: video.outputHeight || video.baseHeight,
          fps: video.fps || 30,
          cursor: game.captureCursor !== false,
          encoder,
          tracks: backends.audioTracks([...others, ...inputs]),
          cover: coverFromSources(sources),
          target: session.target,
        };
        if (o.cover) o.coverImage = await renderCover(o.cover, { ffmpeg: this.ffmpegPath });
        const cmd = await backends.captureCommand(b, o, fifo);
        if (cmd.coverMissing) {
          // Never record a chat the user asked to hide.
          throw new Error('The chat overlay needs a C compiler (package "gcc") and a current gpu-screen-recorder. Install them, or turn the chat overlay off in the video settings.');
        }
        return cmd;
      },
    });
    session.capture.on('end', () => {
      clearInterval(session.watch);
      mics.close();
      this.live.delete(session);
    });
    try {
      await session.capture.start();
    } catch (e) {
      mics.close();
      this.live.delete(session);
      log(`[recorder] ${e.message}`);
      if (!quiet) this.notify('Video recording did not start', e.message);
      throw e;
    }
    if (gameExit && exe) {
      let seen = false;
      session.watch = setInterval(() => {
        const running = this.isGameRunning(exe);
        if (seen && !running) {
          log(`[recorder] ${exe} has exited`);
          session.capture.stop();
        }
        seen = seen || running;
      }, 3000);
      session.watch.unref?.();
    }
    return session;
  }

  async startReplays(options, settings) {
    if (this.replay || this.starting) throw new Error('the replay buffer is already running');
    this.starting = true;
    this.volumes.clear();
    const open = (how) => this.open(options.rootFolder, options.bufferSecond * 1000 + 3000, settings, options.autoShutdownOnGameExit, how);
    let session;
    try {
      session = await open();
    } finally {
      this.starting = false;
    }
    if (!this.adoptReplay(session)) return;
    log('[recorder] replay buffer running');
    this.emit('replays-started', {});
    if (session.auto) this.followGame(settings, open);
  }

  /** Make `session` the replay buffer. False if its capture is already over. */
  adoptReplay(session) {
    this.replay = session;
    const ended = (error) => {
      if (this.replay !== session) return; // replaced by followGame()
      this.replay = null;
      this.follow?.stop();
      this.follow = null;
      if (error) {
        log(`[recorder] ${error}`);
        this.notify('Video recording stopped', error);
      }
      this.emit('replays-stopped', error ? { error, reason: -1000 } : {});
      session.capture.dispose();
    };
    if (session.capture.ended) {
      ended(session.capture.failure());
      return false;
    }
    session.capture.once('end', ended);
    return true;
  }

  /**
   * While the replay buffer runs, move it to the game's monitor whenever the
   * game turns up on another one. A clip that is being recorded at that moment
   * is finished from the old monitor.
   */
  followGame(settings, open) {
    const exe = settings.sources?.find((s) => s.name === 'game')?.properties?.gameProcess;
    let timer = null;
    let moving = false;
    const move = async () => {
      const old = this.replay;
      const { name } = follow;
      if (moving || !old || this.follow !== follow || name === old.target) return;
      moving = true;
      try {
        log(`[recorder] the game is on ${name}, not ${old.target}: moving the recording there`);
        const session = await open({ target: name, quiet: true });
        if (this.replay !== old || session.capture.ended) {
          // Stopped in the meantime.
          session.capture.stop();
          session.capture.dispose();
          return;
        }
        this.adoptReplay(session);
        old.capture.retire();
      } catch {
        // Logged by open(). The old monitor is better than no recording.
      } finally {
        moving = false;
      }
      if (this.replay && follow.name !== this.replay.target && this.replay !== old) later();
    };
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(move, 1000); // windows jump around while a game starts
      timer.unref?.();
    };
    const follow = new GameOutput(this.gameWindows(exe), later);
    this.follow = follow;
    if (follow.games.length) follow.start();
  }

  async stopReplays() {
    const session = this.replay;
    if (!session) return;
    const done = new Promise((resolve) => this.once('replays-stopped', resolve));
    session.capture.stop();
    await done;
  }

  /** Save the last `pastDuration` ms and everything until the returned handle is stopped. */
  async captureReplay(options, callback) {
    if (!this.replay) throw new Error('the replay buffer is not running');
    const { capture } = this.replay;
    const filePath = path.join(capture.root, withExt(options.fileName));
    const pin = capture.clip(options.pastDuration || 0);
    let timer = null;
    let done = false;
    const finish = async () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      capture.off('end', finish);
      let video;
      try {
        video = await capture.save(pin, filePath);
        log(`[recorder] saved ${filePath} (${(video.duration / 1000).toFixed(1)} s)`);
      } catch (e) {
        log(`[recorder] ${e.message}`);
        video = { filePath, duration: 0, startTimeEpoch: Date.now(), error: e.message };
      }
      active.callback?.(video);
    };
    const arm = (ms) => {
      clearTimeout(timer);
      timer = setTimeout(finish, ms);
    };
    const active = {
      callback,
      timeout: options.timeout,
      stop(cb) {
        this.stopAfter(0, cb);
      },
      stopAfter(ms, cb) {
        if (cb) this.callback = cb;
        if (!done) arm(Math.max(0, ms));
      },
    };
    if (options.timeout) arm(options.timeout);
    // The game may exit in the middle of a fight: keep what there is.
    capture.once('end', finish);
    return active;
  }

  async startRecording(options, settings, listener) {
    if (this.recording || this.startingRecording) throw new Error('a recording is already running');
    this.startingRecording = true;
    const filePath = withExt(options.filePath);
    try {
      const own = this.replay ? null : await this.open(path.dirname(filePath), Infinity, settings, options.autoShutdownOnGameExit);
      const { capture } = own || this.replay;
      this.recording = { own, capture, filePath, listener, pin: capture.clip(own ? Infinity : 0) };
    } finally {
      this.startingRecording = false;
    }
    this.onRecordingEnd = () => this.stopRecording().catch(() => {});
    this.recording.capture.once('end', this.onRecordingEnd);
    this.emit('recording-started', { filePath });
  }

  async stopRecording(listener) {
    const rec = this.recording;
    if (!rec) throw new Error('no recording is running');
    this.recording = null;
    rec.capture.off('end', this.onRecordingEnd);
    let args;
    try {
      args = { ...(await rec.capture.save(rec.pin, rec.filePath)), hasError: false };
    } catch (e) {
      args = { filePath: rec.filePath, duration: 0, hasError: true, error: e.message, reason: -4 };
    }
    if (rec.own) {
      rec.capture.stop();
      rec.capture.dispose();
    }
    log(`[recorder] recording ${args.error ? `failed: ${args.error}` : `saved: ${args.filePath}`}`);
    rec.listener?.(args);
    listener?.(args);
    this.emit('recording-stopped', args);
  }

  /** Volume of a microphone while recording (push-to-talk). */
  async updateAudioDevice({ name, volume }) {
    if (volume === undefined) return;
    this.volumes.set(name, volume);
    for (const s of this.live) await s.mics.setVolume(name, volume);
  }

  /**
   * Archon's "visible windows": apps that play sound, for its audio settings,
   * and the running games, by which it finds the preview's source.
   */
  async visibleWindows() {
    const b = await backends.detect();
    const games = this.games().map((g) => ({ processId: 0, moduleName: g.exe, title: g.title }));
    const names = b.kind ? await backends.audioApps(b) : [];
    return [...games, ...names.filter((n) => !games.some((g) => g.moduleName === n)).map((name) => ({ processId: 0, moduleName: name, title: name }))];
  }

  /** Archon's "desktop capture sources": the running games and the monitors. */
  async captureSources() {
    const b = await backends.detect();
    const list = b.kind ? await backends.monitors(b) : [];
    return [
      ...this.games().map((g, i) => ({ id: `window:${i + 1}:0`, name: g.title, displayId: '' })),
      ...list.map((m, i) => ({ id: `screen:${i}:0`, name: m.name, displayId: m.name })),
    ];
  }

  /** The running game's picture without disturbing the user, or null. */
  async previewGameFrame() {
    if (this.previewSource?.displayId) return null;
    const b = await backends.detect();
    return b.kind === 'gsr' ? preview.gameFrame(this.games(), await backends.monitors(b)) : null;
  }

  async previewScreenshot(delayMs) {
    const b = await backends.detect();
    if (!b.kind) throw new Error(b.error);
    // Ask which monitor is active only when the user has switched to the game.
    await sleep(delayMs);
    const { target } = b.kind === 'gsr' ? await backends.captureTarget(b, { monitorId: this.previewSource?.displayId, gameOutput: () => this.findGame() }) : { target: 'screen' };
    return { file: await preview.screenshot(b, target) };
  }

  shutdown() {
    this.follow?.stop();
    for (const s of this.live) {
      s.capture?.killNow();
      s.mics.close();
    }
    this.live.clear();
  }
}

module.exports = { Recorder };
