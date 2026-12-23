'use strict';
// Load-time compatibility patches for specific apps.
//
// Some app code is guarded with `process.platform !== "win32"` although the
// guarded feature works on Linux once Linuxwolf answers the Windows calls
// behind it (for example Steam's "Running" flag via reg.exe). Spoofing
// process.platform globally would break the app's path handling, so instead
// Linuxwolf rewrites those few guards in memory when the app's bundle is
// compiled. The app's own files are never changed.
//
// Each patch matches by pattern, not by minified names, so it survives most
// app updates. A patch that no longer matches is logged and skipped; the
// app then behaves as without Linuxwolf for that feature.

const fs = require('fs');
const Module = require('module');
const path = require('path');
const log = require('../log');

const APPS = [require('./metabot'), require('./archon')];

/** By Overwolf uid, or by package name for apps that ship without one. */
function forApp(uid, name) {
  return APPS.find((a) => (a.uid ? a.uid === uid : a.packageName === name)) || null;
}

/** Apply a patch set to source text. Returns { source, report }. */
function applyPatches(source, patches) {
  const report = [];
  let out = source;
  for (const p of patches) {
    if (typeof p.apply === 'function') {
      // Custom patch: returns { source, count }.
      const r = p.apply(out);
      const ok = p.expect === 'one' ? r.count === 1 : r.count >= 1;
      if (ok) out = r.source;
      report.push({ id: p.id, count: r.count, ok });
      continue;
    }
    const re = new RegExp(p.find.source, p.find.flags.includes('g') ? p.find.flags : `${p.find.flags}g`);
    const count = [...out.matchAll(re)].length;
    const ok = p.expect === 'one' ? count === 1 : count >= 1;
    if (ok) out = out.replace(re, p.replace);
    report.push({ id: p.id, count, ok });
  }
  return { source: out, report };
}

function logReport(app, report) {
  for (const r of report) {
    log(`[compat] ${app.name}: ${r.id} ${r.ok ? 'applied' : 'DID NOT MATCH'} (${r.count}x)`);
  }
}

/**
 * Preload scripts are read by Chromium, not by Node's module loader, so they
 * cannot be patched in memory. Returns a function that maps the app's preload
 * path to a patched copy in the app's own data folder.
 */
function preloadPatcher(app, appRoot, { version, cacheDir }) {
  const done = new Map();
  return (file) => {
    const patches = (app.preloads || {})[path.relative(appRoot, file)];
    if (!patches) return file;
    if (!done.has(file)) {
      const { source, report } = applyPatches(fs.readFileSync(file, 'utf8'), patches);
      logReport(app, report);
      fs.mkdirSync(cacheDir, { recursive: true });
      const out = path.join(cacheDir, `${version}-${path.basename(file)}`);
      fs.writeFileSync(out, source);
      done.set(file, out);
    }
    return done.get(file);
  };
}

function install(uid, appRoot, { name, version, cacheDir } = {}) {
  const app = forApp(uid, name);
  if (!app) {
    log(`[compat] no compatibility patches for app ${uid || name}`);
    return null;
  }
  if (app.preloads) globalThis.__linuxwolf.preload = preloadPatcher(app, appRoot, { version, cacheDir });
  const targets = new Map(Object.entries(app.files).map(([rel, patches]) => [path.join(appRoot, rel), patches]));
  const origCompile = Module.prototype._compile;
  Module.prototype._compile = function (content, filename) {
    const patches = targets.get(filename);
    if (patches) {
      const { source, report } = applyPatches(content, patches);
      logReport(app, report);
      content = source;
    }
    return origCompile.call(this, content, filename);
  };
  return app;
}

module.exports = { install, applyPatches, forApp };
