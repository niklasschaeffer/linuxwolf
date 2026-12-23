'use strict';
// Linuxwolf's `app.overwolf`, the API that the ow-electron fork adds to
// Electron's `app` object.
//
// ow-electron loads optional "packages" (gep, overlay, recorder, utility,
// ads) at runtime and announces each with packages.emit('ready', e, name,
// version). Apps check `app.overwolf?.packages` and switch features off when
// it is missing. Linuxwolf only announces the packages it really implements,
// selected with LINUXWOLF_OW_PACKAGES (comma separated). Default: what the
// app's entry in src/compat asks for, otherwise none, which is what MetaBot
// needs for Aniimo.

const path = require('path');
const { EventEmitter } = require('events');
const log = require('./log');
const proc = require('./proc');
const owGames = require('./opk/games');
const { WinPaths } = require('./opk/winpath');

const RUNTIME_VERSION = require('../package.json').version;

/** Steam app id -> Overwolf game id, for GEP game detection. */
const OVERWOLF_GAME_IDS = {
  // Filled in as games get verified. See crates/lw-detect/src/games.rs.
};

class Gep extends EventEmitter {
  constructor() {
    super();
    this.required = new Map();
    this.running = new Map();
    this.timer = null;
  }
  async setRequiredFeatures(gameId, features) {
    this.required.set(Number(gameId), features || []);
    log(`[gep] setRequiredFeatures(${gameId}, ${JSON.stringify(features)}) -> accepted, no events yet`);
    return true;
  }
  async getInfo(gameId) {
    return { gameId: Number(gameId), info: {} };
  }
  async getFeatures() {
    return [];
  }
  start() {
    if (this.timer) return;
    const tick = () => {
      const now = new Map();
      for (const g of proc.scan()) {
        const owId = g.steamAppId && OVERWOLF_GAME_IDS[g.steamAppId];
        if (owId) now.set(owId, g);
      }
      for (const [id, g] of now) {
        if (this.running.has(id)) continue;
        const event = { gameId: id, name: g.exe, pid: g.pid, enable: () => {}, disable: () => {} };
        this.emit('game-detected', event, id, g.exe, {});
      }
      for (const id of this.running.keys()) if (!now.has(id)) this.emit('game-exit', {}, id, '', {});
      this.running = now;
    };
    this.timer = setInterval(tick, 2000);
    this.timer.unref?.();
    tick();
  }
}

/** Tells the app when one of its games starts or exits under Wine/Proton. */
class Utility extends EventEmitter {
  constructor({ procRoot, interval = 3000 } = {}) {
    super();
    this.procRoot = procRoot;
    this.interval = interval;
    this.games = [];
    this.running = new Map(); // pid -> event
  }
  async scan() {
    return [];
  }
  async trackGames(filter) {
    this.games = (filter && filter.gamesIds) || [];
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.interval);
    this.timer.unref?.();
    // The app adds its listeners right after this call returns.
    setTimeout(() => this.tick(), Math.min(500, this.interval)).unref?.();
  }
  tick() {
    const now = new Map();
    for (const g of owGames.running(this.games, this.procRoot)) now.set(g.pid, g);
    for (const [pid, event] of this.running) {
      if (now.has(pid)) continue;
      this.running.delete(pid);
      log(`[utility] game exited: ${event.name}`);
      this.emit('game-exit', event);
    }
    for (const [pid, g] of now) {
      if (this.running.has(pid)) continue;
      // Linux path of the exe, so the app can look into the game's folder.
      const paths = new WinPaths({ appDrive: '', prefix: () => g.winePrefix });
      const fullPath = paths.toLinux(g.exePath) || g.exePath.replace(/\\/g, '/');
      const event = { id: g.classId * 10 + 1, classId: g.classId, name: g.title, supported: true, type: 'Game', processInfo: { pid, fullPath, isElevated: false } };
      this.running.set(pid, event);
      log(`[utility] game started: ${g.title} (${fullPath})`);
      this.emit('game-launched', event);
    }
  }
}

const IMPLEMENTATIONS = {
  gep: () => {
    const g = new Gep();
    g.start();
    return g;
  },
  utility: () => new Utility(),
  recorder: (packages) => {
    const { app, ipcMain, Notification } = require('electron');
    const { Recorder } = require('./recorder');
    const recorder = new Recorder({
      notify: (title, body) => {
        if (Notification.isSupported()) new Notification({ title, body }).show();
      },
      games: () => [...(packages.utility?.running.values() || [])].map((g) => ({ pid: g.processInfo.pid, exe: path.basename(g.processInfo.fullPath), title: g.name })),
    });
    ipcMain.handle('linuxwolf:preview-game-frame', () => recorder.previewGameFrame());
    ipcMain.handle('linuxwolf:preview-screenshot', (e, delayMs) => recorder.previewScreenshot(Number(delayMs) || 0));
    if (globalThis.__linuxwolf) globalThis.__linuxwolf.recorder = recorder;
    app.on('will-quit', () => recorder.shutdown());
    process.on('exit', () => recorder.shutdown());
    return recorder;
  },
};

class Packages extends EventEmitter {
  constructor(enabled) {
    super();
    this.enabled = enabled;
    this.announced = [];
  }
  /** Apps that subscribe after a package became ready still hear about it. */
  on(event, listener) {
    super.on(event, listener);
    if (event === 'ready') for (const args of this.announced) setImmediate(() => listener(...args));
    return this;
  }
  announce() {
    for (const name of this.enabled) {
      const make = IMPLEMENTATIONS[name];
      if (!make) {
        log(`[overwolf] package "${name}" is not implemented, skipping`);
        continue;
      }
      if (!this[name]) this[name] = make(this);
      log(`[overwolf] package ready: ${name}`);
      this.emit('loading', {}, name);
      const ready = [{}, name, `linuxwolf-${RUNTIME_VERSION}`];
      this.announced.push(ready);
      this.emit('ready', ...ready);
    }
  }
  relaunch() {
    this.announced = [];
    setTimeout(() => this.announce(), 500);
  }
}

function install(app, { uid, packages = [] } = {}) {
  const enabled = String(process.env.LINUXWOLF_OW_PACKAGES ?? packages.join(','))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const overwolf = {
    isLinuxwolf: true,
    version: `linuxwolf-${RUNTIME_VERSION}`,
    uid: uid || null,
  };
  if (enabled.length) {
    overwolf.packages = new Packages(enabled);
    // Real ow-electron announces packages a moment after app ready.
    app.whenReady().then(() => setTimeout(() => overwolf.packages.announce(), 1000));
  }
  // Ads APIs (openAdPrivacySettingsWindow, generateUserEmailHashes,
  // setUserEmailHashes) are left out on purpose: no Overwolf ads SDK here.
  Object.defineProperty(app, 'overwolf', { value: overwolf, configurable: true, enumerable: false });
  log(`[overwolf] app.overwolf installed, packages: ${enabled.length ? enabled.join(', ') : 'none'}`);
  return overwolf;
}

module.exports = { install, Packages, Utility, OVERWOLF_GAME_IDS };
