'use strict';
// Which monitor the game's window is on. Asking KWin for the "active" monitor
// is not enough: that is where the focused window is, which is often the
// recording app itself.

const { listen } = require('../dbus');
const { runScript } = require('../kwin');
const log = require('../log');

/* Runs inside KWin. Self-contained: it is passed on as source text. */
function script(target, games) {
  /* global workspace, callDBus */
  let last = '';
  const isGame = (w) => games.some((g) => w.pid === g.pid
    || String(w.resourceClass).toLowerCase() === g.exe.toLowerCase()
    || g.titles.includes(w.caption));
  const report = () => {
    let best = null;
    for (const w of workspace.windowList()) {
      if (w.deleted || !w.output || !isGame(w)) continue;
      // The game's biggest window: splash screens and dialogs are smaller.
      if (!best || w.width * w.height > best.width * best.height) best = w;
    }
    if (!best || best.output.name === last) return;
    last = best.output.name;
    callDBus(target, '/', 'dev.linuxwolf.Recorder', 'GameOutput', last);
  };
  const watch = (w) => {
    w.outputChanged.connect(report);
    w.captionChanged.connect(report);
    w.frameGeometryChanged.connect(report);
  };
  workspace.windowList().forEach(watch);
  workspace.windowAdded.connect((w) => {
    watch(w);
    report();
  });
  report();
}

class GameOutput {
  /** games: [{ pid, exe, title }]; onChange(name) when the game moves to another monitor. */
  constructor(games, onChange = () => {}) {
    this.games = games.map(({ pid, exe, title }) => ({ pid, exe, titles: [title, title.split(':')[0]] }));
    this.onChange = onChange;
    this.name = null;
    this.waiting = new Set();
  }

  /** Start watching. Never rejects: without KWin the monitor stays unknown. */
  async start() {
    try {
      this.bus = await listen((member, name) => {
        if (member !== 'GameOutput' || !name || this.stopped) return;
        this.name = name;
        for (const done of this.waiting) done();
        this.onChange(name);
      });
      const unload = await runScript(`(${script})(${JSON.stringify(this.bus.name)}, ${JSON.stringify(this.games)});`);
      if (this.stopped) unload();
      else this.unload = unload;
    } catch (e) {
      log(`[recorder] cannot ask KWin where the game is: ${e.message}`);
      this.stop();
    }
  }

  /** The game's monitor, waiting for its window if it has none yet. Null if unknown. */
  async get(timeoutMs) {
    if (!this.name && !this.stopped) {
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          this.waiting.delete(done);
          resolve();
        };
        const timer = setTimeout(done, timeoutMs);
        this.waiting.add(done);
      });
    }
    return this.name;
  }

  stop() {
    this.stopped = true;
    for (const done of this.waiting) done();
    this.unload?.();
    this.unload = null;
    this.bus?.close();
  }
}

module.exports = { GameOutput, script };
