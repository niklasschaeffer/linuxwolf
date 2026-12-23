'use strict';
// Small helpers for the recorder.

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');

/** Full path of a command in PATH, or null. */
function which(name, envPath = process.env.PATH || '') {
  for (const dir of envPath.split(':').filter(Boolean)) {
    const f = path.join(dir, name);
    try {
      fs.accessSync(f, fs.constants.X_OK);
      if (fs.statSync(f).isFile()) return f;
    } catch {}
  }
  return null;
}

/** Run a command, never rejects: { ok, stdout, stderr }. */
function run(cmd, args, timeout = 10000) {
  return new Promise((resolve) => {
    childProcess.execFile(cmd, args, { timeout, maxBuffer: 16 << 20 }, (err, stdout, stderr) =>
      resolve({ ok: !err, stdout: String(stdout || ''), stderr: String(stderr || '') || String((err && err.message) || '') }),
    );
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

module.exports = { which, run, sleep };
