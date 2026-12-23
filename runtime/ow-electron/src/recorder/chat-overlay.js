'use strict';
// Archon's chat overlay: a picture that hides the game chat in recordings.
//
// The app describes it as OBS sources, placed in the coordinates of the
// configured output size. Here it becomes one box and one raw RGBA picture of
// exactly that size. The picture always lies on an opaque background, so
// whatever goes wrong with it, the chat stays hidden.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('../log');
const { run } = require('./util');

const MAX_BYTES = 20 << 20;
const CACHE_DAYS = 7;

const dataDir = () => path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'linuxwolf');

/**
 * { x, y, width, height, color, image, fit } in output pixels, or null.
 * fit: "center" (Archon's own picture, original size) or "cover" (the
 * user's picture, scaled to fill the box).
 */
function coverFromSources(sources = []) {
  const picture = sources.find((s) => s.name === 'chat-overlay');
  const src = sources.find((s) => s.name === 'chat-overlay-background') || picture;
  if (!src) return null;
  const p = src.properties || {};
  const t = p.transform || {};
  const width = p.width || t.boundsWidth;
  const height = p.height || t.boundsHeight;
  if (!width || !height) return null;
  return {
    x: Math.max(0, Math.round(t.positionX || 0)),
    y: Math.max(0, Math.round(t.positionY || 0)),
    width: Math.round(width),
    height: Math.round(height),
    color: /^#([0-9a-f]{6})/i.exec(p.color || '')?.[1] || '000000',
    image: picture?.properties?.path || null,
    fit: picture?.properties?.transform?.boundsType === 'ScaleOuter' ? 'cover' : 'center',
  };
}

/** Local file for a picture given as path or http(s) URL. Downloads are cached. */
async function localImage(src, { dir = path.join(dataDir(), 'chat-overlay'), fetch = globalThis.fetch, timeoutMs = 4000 } = {}) {
  if (!/^https?:/i.test(src)) return src;
  const file = path.join(dir, crypto.createHash('sha256').update(src).digest('hex').slice(0, 32));
  let age = Infinity;
  try {
    age = Date.now() - fs.statSync(file).mtimeMs;
  } catch {}
  if (age < CACHE_DAYS * 86400e3) return file;
  try {
    const r = await fetch(src, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    if (Number(r.headers.get('content-length')) > MAX_BYTES) throw new Error('too large');
    const data = Buffer.from(await r.arrayBuffer());
    if (data.length > MAX_BYTES) throw new Error('too large');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${file}.${process.pid}`, data);
    fs.renameSync(`${file}.${process.pid}`, file);
  } catch (e) {
    if (age === Infinity) throw e;
  }
  return file;
}

/**
 * Write the box as raw RGBA, width x height. Returns the file, or null when
 * the picture is not usable (the box is then painted in its plain colour).
 */
async function renderCover(cover, { ffmpeg = 'ffmpeg', out = path.join(dataDir(), 'chat-overlay.rgba'), ...opts } = {}) {
  if (!cover.image) return null;
  const { width: w, height: h } = cover;
  try {
    const file = await localImage(cover.image, opts);
    const fit = cover.fit === 'cover'
      ? `scale=${w}:${h}:force_original_aspect_ratio=increase,crop=${w}:${h}`
      : `crop='min(iw,${w})':'min(ih,${h})'`;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    const r = await run(ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-protocol_whitelist', 'file', '-i', `file:${file}`,
      '-filter_complex', `color=0x${cover.color}:s=${w}x${h},format=rgba[bg];[0:v]${fit},format=rgba[img];[bg][img]overlay=(W-w)/2:(H-h)/2:format=rgb,format=rgba`,
      '-frames:v', '1', '-f', 'rawvideo', `file:${out}`,
    ], 5000);
    if (!r.ok) throw new Error(r.stderr.trim().split('\n').pop());
    if (fs.statSync(out).size !== w * h * 4) throw new Error('unexpected picture size');
    return out;
  } catch (e) {
    fs.rmSync(out, { force: true });
    log(`[recorder] chat overlay picture not usable, hiding the chat with a plain box: ${e.message}`);
    return null;
  }
}

module.exports = { coverFromSources, localImage, renderCover };
