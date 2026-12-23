'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { applyPatches, forApp } = require('../src/compat');
const { Packages, Utility } = require('../src/overwolf');
const { sleep } = require('../src/recorder/util');
const { tmpdir, fakeProc } = require('./helpers');

// Synthetic minified code in the shape of the guarded places.
const MAIN = [
  'X.isElectronOverwolf&&(ne.app.overwolf.packages.on("failed-to-initialize",f),ne.app.overwolf.packages.on("ready",g));',
  'function rec(){return P4&&X.isElectronOverwolf&&hc()==="win32"}',
  'function ovl(){return X.isElectronOverwolf&&hc()==="win32"}',
  '(0,os.platform)()==="win32"&&(process.defaultApp?a():b());',
  'new B({webPreferences:{preload:zl.join(__dirname,"preloads/preload.js")}});',
  're("get-desktop-capture-sources",async()=>e==="linux"?[]:(await d.getSources({})).map(f));',
  're("set-recording-preview-source",async(g,v)=>{Q=v});',
  'function vis(){return new Promise(e=>{if(process.platform!=="win32")return e([]);let t=(0,cp.spawn)("powershell",[])})}',
].join('');

test('Archon patches open detection and recording, not the overlay', () => {
  const app = forApp(null, 'archon');
  assert.deepEqual(app.packages, ['utility', 'recorder']);
  const { source, report } = applyPatches(MAIN, app.files['js/main.js']);
  for (const r of report) assert.ok(r.ok, `${r.id} did not match`);
  assert.match(source, /ne\.app\.overwolf&&\(ne\.app\.overwolf\.packages\.on/);
  assert.match(source, /function rec\(\)\{return P4\}/);
  assert.match(source, /function ovl\(\)\{return X\.isElectronOverwolf&&hc\(\)==="win32"\}/);
  assert.match(source, /preload:globalThis\.__linuxwolf\.preload\(zl\.join/);

  assert.match(source, /async\(\)=>globalThis\.__linuxwolf\.recorder\?globalThis\.__linuxwolf\.recorder\.captureSources\(\):\(await/);
  assert.match(source, /async\(g,v\)=>\{globalThis\.__linuxwolf\.recorder&&\(globalThis\.__linuxwolf\.recorder\.previewSource=v\);Q=v\}/);

  const pre = applyPatches('this.getRecordingService=()=>this.getOS()==="win32"?new A:new B;', app.preloads['js/preloads/preload.js']);
  assert.match(pre.source, /^this\.getRecordingService=\(\)=>true\?new A:new B;\n;require\(".*preview-page\.js"\);\n$/);
});

test('apps that subscribe late still hear about ready packages', async () => {
  const p = new Packages(['utility']);
  p.announce();
  const seen = [];
  p.on('ready', (e, name) => seen.push(name));
  await sleep(10);
  assert.deepEqual(seen, ['utility']);
});

test('utility reports WoW retail starting and exiting', () => {
  const root = tmpdir();
  const wow = (pid, dir, exe) => fakeProc(root, pid, [`C:\\Program Files (x86)\\World of Warcraft\\${dir}\\${exe}`], { WINEPREFIX: '/nonexistent' });
  const u = new Utility({ procRoot: root });
  u.games = [765, 21630];
  const seen = [];
  u.on('game-launched', (e) => seen.push(['start', e.classId, e.processInfo.pid]));
  u.on('game-exit', (e) => seen.push(['exit', e.classId, e.processInfo.pid]));
  wow(100, '_retail_', 'Wow.exe');
  wow(101, '_forever_', 'Wow.exe'); // another game, not tracked here
  wow(102, '_classic_era_', 'WowClassic.exe');
  u.tick();
  u.tick();
  assert.deepEqual(seen.sort(), [['start', 21630, 102], ['start', 765, 100]]);
  require('fs').rmSync(`${root}/100`, { recursive: true });
  u.tick();
  assert.deepEqual(seen.at(-1), ['exit', 765, 100]);
});
