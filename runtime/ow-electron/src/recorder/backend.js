'use strict';
// How frames and sound are captured and encoded on Linux.
//
// "gsr": gpu-screen-recorder (https://git.dec05eba.com/gpu-screen-recorder).
//   Works on Wayland and X11, encodes on the GPU. It records a monitor, not a
//   window: Wayland has no way to grab another app's window without the
//   desktop's screen-share dialog.
// "x11": ffmpeg's x11grab with x264, only for X11 sessions without
//   gpu-screen-recorder.
//
// Both write a low-latency Matroska stream into a named pipe; buffer.js cuts
// it into segments.

const fs = require('fs');
const os = require('os');
const path = require('path');
const log = require('../log');
const { which, run } = require('./util');

const GSR_FLATPAK = 'com.dec05eba.gpu_screen_recorder';
const MKV_LIVE = { live: 1, cluster_time_limit: 100 };

// Archon and other apps know encoders by their OBS names.
const OBS_ENCODERS = {
  nvidia: { h264: 'obs_nvenc_h264_tex', hevc: 'obs_nvenc_hevc_tex', av1: 'obs_nvenc_av1_tex' },
  amd: { h264: 'h264_texture_amf', hevc: 'h265_texture_amf', av1: 'av1_texture_amf' },
  intel: { h264: 'obs_qsv11_v2', hevc: 'obs_qsv11_hevc', av1: 'obs_qsv11_av1' },
};
const SOFTWARE = 'obs_x264';

function isWayland(env = process.env) {
  return env.XDG_SESSION_TYPE === 'wayland' || Boolean(env.WAYLAND_DISPLAY);
}

/** { kind, cmd: [file, ...args] } or { kind: null, error }. */
async function detect(env = process.env) {
  if (!which('ffmpeg', env.PATH) || !which('ffprobe', env.PATH)) {
    return { kind: null, error: 'Video recording needs ffmpeg. Install the "ffmpeg" package.' };
  }
  if (env.LINUXWOLF_RECORDER !== 'x11') {
    const native = which('gpu-screen-recorder', env.PATH);
    if (native) return { kind: 'gsr', cmd: [native] };
    if (which('flatpak', env.PATH) && (await run('flatpak', ['info', GSR_FLATPAK])).ok) {
      return { kind: 'gsr', cmd: ['flatpak', 'run', '--command=gpu-screen-recorder', GSR_FLATPAK], flatpak: true };
    }
  }
  if (!isWayland(env) && env.DISPLAY) return { kind: 'x11', cmd: [which('ffmpeg', env.PATH)] };
  return {
    kind: null,
    error: 'Video recording needs gpu-screen-recorder. Install the "gpu-screen-recorder" package (Arch: sudo pacman -S gpu-screen-recorder) or its Flatpak.',
  };
}

const gsr = (backend, args, timeout) => run(backend.cmd[0], [...backend.cmd.slice(1), ...args], timeout);

/** `gpu-screen-recorder --info` -> { section: [lines] }. */
function parseInfo(text) {
  const out = {};
  let cur = null;
  for (const line of text.split('\n').map((l) => l.trim()).filter(Boolean)) {
    const m = /^section=(.+)$/.exec(line);
    if (m) cur = out[m[1]] = [];
    else if (cur) cur.push(line);
  }
  return out;
}

/** OBS encoder names for what this GPU can encode, best default first. */
function encodersFromInfo(info) {
  const vendor = (info.gpu_info || []).map((l) => /^vendor\|(\w+)/.exec(l)?.[1]).find(Boolean);
  const codecs = new Set(info.video_codecs || []);
  const names = OBS_ENCODERS[vendor] || {};
  const out = ['h264', 'hevc', 'av1'].filter((c) => codecs.has(c) && names[c]).map((c) => names[c]);
  if (codecs.has('h264_software')) out.push(SOFTWARE);
  return out;
}

async function encoders(backend) {
  if (backend.kind !== 'gsr') return [SOFTWARE];
  const r = await gsr(backend, ['--info'], 20000);
  const found = encodersFromInfo(parseInfo(r.stdout));
  if (!found.length) log(`[recorder] gpu-screen-recorder reports no usable encoder: ${r.stderr.trim().split('\n').pop()}`);
  return found;
}

const splitPipe = (text) =>
  text.split('\n').map((l) => l.trim()).filter((l) => l.includes('|')).map((l) => [l.slice(0, l.indexOf('|')), l.slice(l.indexOf('|') + 1)]);

/** Monitors gpu-screen-recorder can record: [{ name, width, height }]. */
async function monitors(backend) {
  if (backend.kind !== 'gsr') return [];
  let r = await gsr(backend, ['--list-monitors']);
  if (!r.ok) r = await gsr(backend, ['--list-capture-options']); // before 5.x
  return splitPipe(r.stdout).flatMap(([name, res]) => {
    const m = /^(\d+)x(\d+)/.exec(res);
    return m ? [{ name, width: Number(m[1]), height: Number(m[2]) }] : [];
  });
}

/** Sound devices: [{ id, name, type: 'input'|'output', isDefault }]. */
async function audioDevices(backend) {
  let rows = [];
  if (backend.kind === 'gsr') {
    rows = splitPipe((await gsr(backend, ['--list-audio-devices'])).stdout);
  } else if (which('pactl')) {
    const r = await run('pactl', ['-f', 'json', 'list', 'sources']);
    try {
      rows = JSON.parse(r.stdout).map((s) => [s.name, s.description || s.name]);
    } catch {}
    if (rows.some(([id]) => !id.endsWith('.monitor'))) rows.unshift(['default_input', 'Default input']);
    if (rows.some(([id]) => id.endsWith('.monitor'))) rows.unshift(['default_output', 'Default output']);
  }
  return rows
    .filter(([id]) => !id.startsWith('linuxwolf_mic_'))
    .map(([id, name]) => ({
      id,
      name,
      type: id === 'default_output' || id.endsWith('.monitor') ? 'output' : 'input',
      isDefault: id === 'default_output' || id === 'default_input',
    }));
}

/** Apps that play sound right now, by the name gpu-screen-recorder records them with. */
async function audioApps(backend) {
  if (backend.kind !== 'gsr') return [];
  return [...new Set((await gsr(backend, ['--list-application-audio'])).stdout.split('\n').map((l) => l.trim()).filter(Boolean))];
}

/** The monitor KWin considers active (the one with the focused window), or null. */
async function activeOutput() {
  if (!which('gdbus')) return null;
  const r = await run('gdbus', ['call', '--session', '--dest', 'org.kde.KWin', '--object-path', '/KWin', '--method', 'org.kde.KWin.activeOutputName'], 3000);
  return /^\('(.*)',\)/.exec(r.stdout.trim())?.[1] || null;
}

/**
 * What to record: { target, auto }. LINUXWOLF_CAPTURE is "auto" (default), a
 * monitor name such as "DP-1", or "portal" (KDE's dialog, asks once which
 * window or screen to share). With "auto" it is the monitor chosen in the app
 * (`monitorId`), else the one the game is on (`gameOutput()` resolves its name
 * or null), else the one with the focused window. `auto` is true when the
 * recording should follow the game to another monitor.
 */
async function captureTarget(backend, { monitorId = null, gameOutput = async () => null, env = process.env } = {}) {
  const wanted = env.LINUXWOLF_CAPTURE || 'auto';
  if (wanted !== 'auto') return { target: wanted, auto: false };
  const list = await monitors(backend);
  const known = (name) => list.some((m) => m.name === name);
  if (known(monitorId)) return { target: monitorId, auto: false };
  if (list.length < 2) return { target: list.length ? list[0].name : 'screen', auto: false };
  const game = await gameOutput();
  if (known(game)) return { target: game, auto: true };
  const active = await activeOutput();
  const target = known(active) ? active : list[0].name;
  log(`[recorder] the game's monitor is not known (yet), starting with ${target}`);
  return { target, auto: true };
}

/** OBS track bit masks -> one list of source ids per recorded track. */
function audioTracks(sources) {
  const tracks = [];
  for (let bit = 0; bit < 8; bit++) {
    const ids = sources.filter((s) => (s.tracks ?? 1) & (1 << bit)).map((s) => s.id);
    if (ids.length) tracks.push([...new Set(ids)]);
  }
  return tracks;
}

/** OBS CRF/CQP value (lower is better) -> gpu-screen-recorder quality preset. */
function gsrQuality(settings = {}) {
  const q = settings.cqp ?? settings.crf ?? 26;
  if (q <= 23) return 'ultra';
  if (q <= 27) return 'very_high';
  if (q <= 32) return 'high';
  return 'medium';
}

function codecOf(type) {
  for (const names of Object.values(OBS_ENCODERS)) {
    for (const [codec, name] of Object.entries(names)) if (name === type) return codec;
  }
  return 'h264';
}

/**
 * Settings both backends work from:
 * { width, height, fps, cursor, encoder: {type, crf|cqp}, tracks: [[id]], cover, target }
 */
function gsrArgs(o, output, { muxerOptions = true, plugin = null } = {}) {
  const args = ['-w', o.target, '-c', 'mkv', '-s', `${o.width}x${o.height}`, '-f', String(o.fps)];
  args.push('-cursor', o.cursor ? 'yes' : 'no', '-k', codecOf(o.encoder.type));
  if (o.encoder.type === SOFTWARE) args.push('-encoder', 'cpu');
  args.push('-bm', 'qp', '-q', gsrQuality(o.encoder), '-keyint', '1', '-ac', 'aac', '-v', 'no');
  args.push(...portalArgs(o.target));
  for (const ids of o.tracks) args.push('-a', ids.join('|'));
  if (muxerOptions) args.push('-ffmpeg-opts', Object.entries(MKV_LIVE).map(([k, v]) => `${k}=${v}`).join(';'));
  if (plugin) args.push('-p', plugin);
  args.push('-o', output);
  return args;
}

function portalArgs(target) {
  if (target !== 'portal') return [];
  const token = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'linuxwolf', 'capture-portal-token');
  return ['-restore-portal-session', 'yes', '-portal-session-token-filepath', token];
}

/** Command that writes one picture of `target` to a .jpg file. */
function screenshotCommand(backend, target, file, display = process.env.DISPLAY) {
  if (backend.kind === 'x11') {
    return { cmd: backend.cmd[0], args: ['-nostdin', '-loglevel', 'error', '-y', '-f', 'x11grab', '-draw_mouse', '0', '-i', display, '-frames:v', '1', '-q:v', '3', file] };
  }
  return { cmd: backend.cmd[0], args: [...backend.cmd.slice(1), '-w', target, '-cursor', 'no', ...portalArgs(target), '-o', file] };
}

function pulseName(id) {
  if (id === 'default_output') return '@DEFAULT_MONITOR@';
  if (id === 'default_input') return '@DEFAULT_SOURCE@';
  return id.replace(/^device:/, '');
}

function x11Args(o, output, display = process.env.DISPLAY) {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y'];
  args.push('-thread_queue_size', '512', '-f', 'x11grab', '-framerate', String(o.fps), '-draw_mouse', o.cursor ? '1' : '0', '-i', display);
  const ids = [...new Set(o.tracks.flat())].filter((id) => !id.startsWith('app:'));
  for (const id of ids) args.push('-thread_queue_size', '512', '-f', 'pulse', '-fragment_size', '4096', '-isync', '0', '-i', pulseName(id)); // low latency, on the video's clock
  // Same picture as in the app's preview: fitted into the output size, so the
  // chat overlay's position matches.
  const filters = [`[0:v]scale=${o.width}:${o.height}:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=${o.width}:${o.height}:(ow-iw)/2:(oh-ih)/2`];
  if (o.cover) {
    const { x, y, width: w, height: h, color = '000000' } = o.cover;
    filters[0] += `,drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=0x${color}:t=fill`;
    if (o.coverImage) {
      args.push('-f', 'rawvideo', '-pixel_format', 'rgba', '-video_size', `${w}x${h}`, '-framerate', '1', '-i', `file:${o.coverImage}`);
      filters[0] += `[bg];[bg][${ids.length + 1}:v]overlay=${x}:${y}:eof_action=repeat`;
    }
  }
  filters[0] += ',format=yuv420p[v]';
  const maps = ['-map', '[v]'];
  o.tracks.map((t) => t.filter((id) => ids.includes(id))).filter((t) => t.length).forEach((t, i) => {
    const inputs = t.map((id) => `[${ids.indexOf(id) + 1}:a]`).join('');
    filters.push(`${inputs}amix=inputs=${t.length}:normalize=0[a${i}]`);
    maps.push('-map', `[a${i}]`);
  });
  args.push('-filter_complex', filters.join(';'), ...maps);
  args.push('-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-crf', String(o.encoder.crf ?? 26), '-force_key_frames', 'expr:gte(t,n_forced)');
  args.push('-c:a', 'aac', '-f', 'matroska');
  for (const [k, v] of Object.entries(MKV_LIVE)) args.push(`-${k}`, String(v));
  args.push('-flush_packets', '1', output);
  return args;
}

const COVER_SRC = path.join(__dirname, '../../native/gsr-chat-cover.c');

/** Build (once) the gpu-screen-recorder plugin that paints the chat overlay. Returns its path or null. */
async function coverPlugin(dir = path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local/share'), 'linuxwolf')) {
  const out = path.join(dir, 'gsr-chat-cover.so');
  try {
    if (fs.statSync(out).mtimeMs >= fs.statSync(COVER_SRC).mtimeMs) return out;
  } catch {}
  const cc = which('cc') || which('gcc') || which('clang');
  if (!cc) return null;
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${out}.${process.pid}`;
  const r = await run(cc, ['-shared', '-fPIC', '-O2', '-o', tmp, COVER_SRC, '-ldl', '-lm'], 30000);
  if (!r.ok) {
    log(`[recorder] could not build the chat cover: ${r.stderr.trim()}`);
    return null;
  }
  fs.renameSync(tmp, out);
  return out;
}

/** Full capture command: { file, args, env, latencyMs, coverMissing }. */
async function captureCommand(backend, o, output) {
  if (backend.kind === 'x11') return { file: backend.cmd[0], args: x11Args(o, output), env: {}, latencyMs: 0 };
  // -ffmpeg-opts and -p are missing in old versions, which reject unknown options.
  const help = await gsr(backend, ['--help']);
  const text = help.stdout + help.stderr;
  const muxerOptions = text.includes('-ffmpeg-opts');
  const plugin = o.cover && /\s\[?-p\b/.test(text) ? await coverPlugin() : null;
  const env = plugin ? {
    LINUXWOLF_COVER: [o.cover.x, o.cover.y, o.cover.width, o.cover.height, o.width, o.height].join(','),
    LINUXWOLF_COVER_COLOR: o.cover.color || '000000',
    LINUXWOLF_COVER_IMAGE: o.coverImage || '',
  } : {};
  const pre = backend.cmd.slice(1);
  if (backend.flatpak) pre.splice(1, 0, ...Object.entries(env).map(([k, v]) => `--env=${k}=${v}`));
  return {
    file: backend.cmd[0],
    args: [...pre, ...gsrArgs(o, output, { muxerOptions, plugin })],
    env,
    // Without live clusters the stream arrives one keyframe interval late.
    latencyMs: muxerOptions ? 0 : 1000,
    coverMissing: Boolean(o.cover && !plugin),
  };
}

module.exports = {
  SOFTWARE, isWayland, detect, parseInfo, encodersFromInfo, encoders, monitors, audioDevices, audioApps,
  captureTarget, audioTracks, gsrQuality, gsrArgs, x11Args, screenshotCommand, coverPlugin, captureCommand,
};
