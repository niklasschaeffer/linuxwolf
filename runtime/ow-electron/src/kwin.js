'use strict';
// Run scripts inside KWin (Plasma's window manager), the only way to ask about
// or change other apps' windows on Wayland.

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const call = (object, method, ...args) => ['call', '--session', '--dest', 'org.kde.KWin', '--object-path', object, '--method', method, ...args];

function gdbus(args) {
  return new Promise((resolve) => {
    childProcess.execFile('gdbus', args, { timeout: 3000 }, (err, stdout, stderr) => resolve({ err, stdout: String(stdout || ''), stderr: String(stderr || '') }));
  });
}

let seq = 0;

/** Load and start a script. Resolves a function that removes it again; rejects when KWin is not there. */
async function runScript(source) {
  const name = `linuxwolf-${process.pid}-${++seq}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'linuxwolf-kwin-'));
  const file = path.join(dir, 'script.js');
  fs.writeFileSync(file, source);
  const load = await gdbus(call('/Scripting', 'org.kde.kwin.Scripting.loadScript', file, name));
  const id = Number(/\((-?\d+),?\)/.exec(load.stdout)?.[1] ?? -1);
  if (load.err || id < 0) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw new Error(load.stderr.trim() || load.stdout.trim() || 'KWin did not load the script');
  }
  for (const object of [`/Scripting/Script${id}`, `/${id}`]) {
    if (!(await gdbus(call(object, 'org.kde.kwin.Script.run'))).err) break;
  }
  return () => {
    fs.rmSync(dir, { recursive: true, force: true });
    // Detached, so it also works while the app quits.
    const p = childProcess.spawn('gdbus', call('/Scripting', 'org.kde.kwin.Scripting.unloadScript', name), { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  };
}

module.exports = { runScript };
