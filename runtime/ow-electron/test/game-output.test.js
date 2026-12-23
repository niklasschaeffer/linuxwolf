'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { listen } = require('../src/dbus');
const { script } = require('../src/recorder/game-output');
const { Recorder } = require('../src/recorder');
const { which, sleep } = require('../src/recorder/util');
const { tmpdir } = require('./helpers');

const signal = () => {
  const fns = [];
  return { connect: (f) => fns.push(f), emit: (...a) => fns.forEach((f) => f(...a)) };
};
const fakeWindow = (o) => ({ width: 1920, height: 1080, caption: '', resourceClass: '', pid: 1, outputChanged: signal(), captionChanged: signal(), frameGeometryChanged: signal(), ...o });

test('KWin script reports the game\'s monitor, not the one of other windows', () => {
  const calls = [];
  const archon = fakeWindow({ pid: 5, caption: 'Archon App', output: { name: 'DP-2' } });
  const list = [archon];
  const workspace = { windowList: () => list, windowAdded: signal() };
  new Function('workspace', 'callDBus', `(${script})(':1.7', [{ pid: 42, exe: 'Wow.exe', titles: ['World of Warcraft'] }]);`)(workspace, (...a) => calls.push([a[0], a[4]]));
  assert.deepEqual(calls, []);
  const splash = fakeWindow({ pid: 42, width: 300, height: 200, output: { name: 'DP-2' } });
  const wow = fakeWindow({ pid: 99, resourceClass: 'wow.exe', output: { name: 'DP-1' } });
  for (const w of [splash, wow]) {
    list.push(w);
    workspace.windowAdded.emit(w);
  }
  wow.captionChanged.emit();
  wow.output = { name: 'DP-3' };
  wow.outputChanged.emit();
  assert.deepEqual(calls, [[':1.7', 'DP-2'], [':1.7', 'DP-1'], [':1.7', 'DP-3']]);
});

const noBus = !which('dbus-daemon') || !which('gdbus') ? 'needs dbus-daemon and gdbus' : false;

function startBus() {
  const bus = spawn('dbus-daemon', ['--session', '--nofork', '--print-address=1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  return new Promise((resolve) => bus.stdout.once('data', (d) => resolve({ address: String(d).trim(), stop: () => bus.kill() })));
}

test('D-Bus: receives calls from other programs and answers them', { skip: noBus, timeout: 20000 }, async () => {
  const bus = await startBus();
  const { socketPath } = require('../src/dbus');
  const calls = [];
  try {
    const l = await listen((member, text) => member !== 'Introspect' && calls.push([member, text]), { path: socketPath({ DBUS_SESSION_BUS_ADDRESS: bus.address }) });
    assert.match(l.name, /^:\d/);
    for (const text of ['DP-1', 'Bildschirm Ä']) {
      const p = spawn('gdbus', ['call', '--address', bus.address, '--dest', l.name, '--object-path', '/', '--method', 'a.b.GameOutput', text]);
      assert.equal(await new Promise((r) => p.on('exit', r)), 0);
    }
    assert.deepEqual(calls, [['GameOutput', 'DP-1'], ['GameOutput', 'Bildschirm Ä']]);
    l.close();
  } finally {
    bus.stop();
  }
  await assert.rejects(listen(() => {}, { path: '/nonexistent' }));
});

// Stands in for KWin: runs the script with one game window whose monitor is
// the content of $STATE/output.
const FAKE_KWIN = `
const fs = require('fs'), cp = require('child_process');
const state = process.env.STATE;
const read = () => { try { return fs.readFileSync(state + '/output', 'utf8'); } catch { return ''; } };
const on = [];
const sig = (f) => ({ connect: (g) => f && f.push(g) });
const w = { pid: 42, caption: 'x', resourceClass: '', width: 9, height: 9, outputChanged: sig(on), captionChanged: sig(), frameGeometryChanged: sig(), output: { name: read() } };
const workspace = { windowList: () => (w.output.name ? [w] : []), windowAdded: sig(on) };
const callDBus = (to, p, i, m, a) => cp.execFileSync(process.env.REAL_GDBUS, ['call', '--session', '--dest', to, '--object-path', p, '--method', i + '.' + m, a]);
new Function('workspace', 'callDBus', fs.readFileSync(state + '/script.js', 'utf8'))(workspace, callDBus);
setInterval(() => { const n = read(); if (n !== w.output.name) { w.output = { name: n }; on.forEach((f) => f(w)); } }, 100);
setTimeout(() => process.exit(), 25000);
`;
const FAKE_GDBUS = `#!/bin/sh
case "$*" in
  *activeOutputName*) echo "('DP-2',)" ;;
  *loadScript*) for a; do case "$a" in */script.js) cp "$a" "$STATE/script.js" ;; esac; done; echo "(1,)" ;;
  *Script.run*) "$NODE" "$STATE/kwin.js" >/dev/null 2>&1 & echo "()" ;;
esac
`;
const FAKE_GSR = `#!/bin/sh
case "$1" in
  --list-monitors) printf 'DP-1|320x240\\nDP-2|320x240\\n'; exit 0 ;;
  --*) exit 0 ;;
esac
echo "$2" >> "$STATE/targets"
for out; do :; done
exec ffmpeg -nostdin -loglevel error -y -re -f lavfi -i testsrc=s=320x240:r=30 -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -f matroska -live 1 -cluster_time_limit 100 -flush_packets 1 "$out"
`;

test('the replay buffer records the game\'s monitor and follows the game', { skip: noBus || (!which('ffmpeg') && 'needs ffmpeg'), timeout: 60000 }, async () => {
  const dir = tmpdir();
  const bus = await startBus();
  const saved = { ...process.env };
  const targets = () => fs.readFileSync(path.join(dir, 'targets'), 'utf8').trim().split('\n');
  const until = async (ok) => {
    for (let i = 0; i < 100 && !ok(); i++) await sleep(100);
    assert.ok(ok(), String(ok));
  };
  Object.assign(process.env, { STATE: dir, NODE: process.execPath, REAL_GDBUS: which('gdbus'), DBUS_SESSION_BUS_ADDRESS: bus.address, PATH: `${dir}:${process.env.PATH}` });
  delete process.env.LINUXWOLF_CAPTURE;
  delete process.env.LINUXWOLF_RECORDER;
  fs.writeFileSync(path.join(dir, 'gpu-screen-recorder'), FAKE_GSR, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'gdbus'), FAKE_GDBUS, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'kwin.js'), FAKE_KWIN);
  const root = path.join(dir, 'replays');
  const r = new Recorder({ isGameRunning: () => true, games: () => [{ pid: 42, exe: 'Wow.exe', title: 'World of Warcraft' }] });
  const events = [];
  for (const e of ['replays-started', 'replays-stopped']) r.on(e, () => events.push(e));
  const settings = { videoSettings: { baseWidth: 320, baseHeight: 240 }, sources: [{ name: 'game', properties: { gameProcess: 'Wow.exe' } }] };
  try {
    // The game's window is there: its monitor, although DP-2 is active.
    fs.writeFileSync(path.join(dir, 'output'), 'DP-1');
    await r.startReplays({ rootFolder: root, bufferSecond: 5 }, settings);
    assert.deepEqual(targets(), ['DP-1']);

    // It moves while a clip is recorded: the clip is kept, the buffer moves.
    await sleep(1500);
    let video = null;
    const clip = await r.captureReplay({ fileName: 'clip', pastDuration: 1000 }, (v) => (video = v));
    fs.writeFileSync(path.join(dir, 'output'), 'DP-2');
    await until(() => r.replay.target === 'DP-2');
    assert.deepEqual(targets(), ['DP-1', 'DP-2']);
    clip.stopAfter(0);
    await until(() => video);
    assert.equal(video.error, undefined);
    assert.ok(fs.existsSync(path.join(root, 'clip.mp4')));
    // The old capture is gone, the new one runs.
    await until(() => fs.readdirSync(root).length === 2);
    assert.equal(await r.isReplayActive(), true);

    await r.stopReplays();
    assert.deepEqual(events, ['replays-started', 'replays-stopped']);
    await until(() => fs.readdirSync(root).length === 1);
  } finally {
    r.shutdown();
    try {
      execFileSync('pkill', ['-f', path.join(dir, 'kwin.js')]);
    } catch {}
    bus.stop();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
