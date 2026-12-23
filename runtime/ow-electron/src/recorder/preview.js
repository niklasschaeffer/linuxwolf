'use strict';
// The scene preview in Archon's video settings, where the user drags the chat
// overlay over the game's chat.
//
// On Windows it is a live capture of the game's window. On Wayland that would
// need the desktop's screen-share dialog, so here it is a still picture of
// what gets recorded: a frame from the Linuxwolf Vulkan layer if the game runs
// with it, otherwise a screenshot after a few seconds in which the user
// switches to the game.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { layerFrame } = require('../opk/capture');
const backends = require('./backend');
const { run } = require('./util');

/** A frame of the running game as { width, height, rgba }, or null. */
async function gameFrame(games, screens) {
  for (const g of games) {
    const f = await layerFrame(g.exe.toLowerCase()).catch(() => null);
    // A game in a smaller window sits elsewhere in the recorded picture.
    if (f && screens.some((m) => m.width === f.width && m.height === f.height)) return f;
  }
  return null;
}

/** Take one picture of what a recording would show. Returns JPEG bytes. */
async function screenshot(backend, target) {
  // Not in /tmp: gpu-screen-recorder's Flatpak has its own.
  const cache = path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache'), 'linuxwolf');
  fs.mkdirSync(cache, { recursive: true });
  const dir = fs.mkdtempSync(path.join(cache, 'preview-'));
  const file = path.join(dir, 'preview.jpg');
  try {
    const { cmd, args } = backends.screenshotCommand(backend, target, file);
    const r = await run(cmd, args, 20000);
    if (!r.ok || !fs.existsSync(file)) throw new Error(r.stderr.trim().split('\n').pop() || 'no picture');
    return fs.readFileSync(file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { gameFrame, screenshot };
