'use strict';
// A running capture, kept as one-second segments on disk.
//
//   capture program -> named pipe -> ffmpeg (copy) -> head.mkv, seg000001.mkv, ...
//
// Old segments are deleted, so the folder is a rolling replay buffer. A
// "clip" pins the segments from a moment in the past, keeps growing until it
// is stopped and is then joined into one .mp4 without re-encoding.
//
// The segments are pieces of one Matroska stream: only head.mkv has the
// stream's header, and head.mkv plus any run of segments is a valid file. So
// ffmpeg opens one input for a clip, however long it is. As files of their
// own, ffmpeg would have to analyse each one (about 50 ms in Full HD), and
// apps do not wait that long for the video: Archon gives up after 30 s.

const childProcess = require('child_process');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const log = require('../log');
const { sleep } = require('./util');

const DIR_PREFIX = '.linuxwolf-';

/** Remove what a crashed Linuxwolf left in `root`. */
function cleanStale(root) {
  let names = [];
  try {
    names = fs.readdirSync(root);
  } catch {}
  for (const n of names) {
    const pid = Number(new RegExp(`^\\${DIR_PREFIX}(\\d+)-`).exec(n)?.[1]);
    if (!pid || fs.existsSync(`/proc/${pid}`)) continue;
    fs.rmSync(path.join(root, n), { recursive: true, force: true });
  }
}

/** Write the Matroska stream that `files` make up, in this order, to an .mp4 file. */
async function remux(ffmpeg, files, filePath, timeout = 300000) {
  const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'matroska', '-i', 'pipe:0', '-map', '0', '-c', 'copy', filePath];
  const proc = childProcess.spawn(ffmpeg, args, { stdio: ['pipe', 'ignore', 'pipe'], timeout, killSignal: 'SIGKILL' });
  let stderr = '';
  proc.stderr.on('data', (d) => {
    stderr = (stderr + d).slice(-4000);
  });
  const exit = new Promise((resolve) => {
    proc.on('error', (e) => resolve(e.message));
    proc.on('close', (code, signal) => resolve(code === 0 ? null : stderr.trim().split('\n').pop() || `ffmpeg ended with ${signal || code}`));
  });
  const read = async function* () {
    for (const f of files) yield await fs.promises.readFile(f);
  };
  const unsent = await pipeline(Readable.from(read(), { highWaterMark: 1 }), proc.stdin).then(() => null, (e) => e.message);
  // If ffmpeg gave up, `unsent` is only a broken pipe and ffmpeg knows why.
  const error = (await exit) || unsent;
  if (error) throw new Error(`the video could not be written: ${error}`);
}

class Capture extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.root    folder for the segments
   * @param {number} o.keepMs  how much of the past to keep
   * @param {(fifo: string) => Promise<{file, args, env, latencyMs}>} o.command
   */
  constructor({ root, keepMs, command, ffmpeg = 'ffmpeg' }) {
    super();
    this.root = root;
    this.keepMs = keepMs;
    this.command = command;
    this.ffmpeg = ffmpeg;
    this.segments = []; // { file, start, end } in stream time (ms)
    this.epoch = Infinity; // wall clock of stream time 0
    this.pins = new Set(); // clips that still need their segments
    this.ended = false;
    this.stopping = false;
    this.stderr = '';
  }

  async start(timeoutMs = 60000) {
    fs.mkdirSync(this.root, { recursive: true });
    cleanStale(this.root);
    this.dir = fs.mkdtempSync(path.join(this.root, `${DIR_PREFIX}${process.pid}-`));
    this.head = path.join(this.dir, 'head.mkv');
    try {
      const fifo = path.join(this.dir, 'stream.mkv');
      childProcess.execFileSync('mkfifo', ['-m', '600', fifo]);
      const cmd = await this.command(fifo);
      if (this.stopping) throw new Error('stopped before the capture started');
      this.latencyMs = cmd.latencyMs || 0;
      const first = new Promise((resolve, reject) => {
        this.once('segment', resolve);
        this.once('end', () => reject(new Error(this.failure())));
        this.startTimer = setTimeout(() => reject(new Error('the screen capture did not deliver a picture')), timeoutMs);
      });
      first.catch(() => {});
      this.startSegmenter(fifo);
      log(`[recorder] ${path.basename(cmd.file)} ${cmd.args.join(' ')}`);
      this.proc = childProcess.spawn(cmd.file, cmd.args, { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...cmd.env } });
      this.proc.stderr.on('data', (d) => {
        this.stderr = (this.stderr + d).slice(-4000);
      });
      this.proc.on('error', (e) => {
        this.stderr += e.message;
        this.captureGone();
      });
      this.proc.on('exit', () => this.captureGone());
      await first;
    } catch (e) {
      this.stop();
      this.dispose();
      throw e;
    } finally {
      clearTimeout(this.startTimer);
    }
  }

  failure() {
    const lines = this.stderr.trim().split('\n').filter(Boolean);
    return `the screen capture stopped: ${lines.filter((l) => /error/i.test(l)).pop() || lines.pop() || 'no error message'}`;
  }

  startSegmenter(fifo) {
    const args = ['-nostdin', '-hide_banner', '-loglevel', 'error', '-fflags', 'nobuffer', '-probesize', '1M', '-analyzeduration', '500000', '-f', 'matroska', '-i', fifo];
    args.push('-map', '0', '-c', 'copy', '-f', 'segment', '-segment_time', '0.5', '-segment_format', 'matroska', '-segment_format_options', 'live=1');
    args.push('-individual_header_trailer', '0', '-segment_header_filename', this.head);
    args.push('-segment_list', 'pipe:1', '-segment_list_type', 'csv', path.join(this.dir, 'seg%06d.mkv'));
    this.seg = childProcess.spawn(this.ffmpeg, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let rest = '';
    this.seg.stdout.on('data', (d) => {
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const l of lines) this.addSegment(l.trim());
    });
    this.seg.stderr.on('data', (d) => log(`[recorder] segments: ${String(d).trim()}`));
    this.seg.on('error', (e) => {
      this.stderr += e.message;
      this.finish();
    });
    this.seg.on('close', () => this.finish());
  }

  addSegment(line) {
    const m = /^"?([^",]+)"?,([\d.]+),([\d.]+)$/.exec(line);
    if (!m) return;
    const seg = { file: path.join(this.dir, m[1]), start: Number(m[2]) * 1000, end: Number(m[3]) * 1000 };
    // A segment is announced when the next one's keyframe arrives, so the
    // earliest announcement seen is the closest to the real clock.
    if (!this.stopping) this.epoch = Math.min(this.epoch, Date.now() - seg.end - this.latencyMs);
    this.segments.push(seg);
    this.prune();
    this.emit('segment', seg);
  }

  prune() {
    const pinned = Math.min(...[...this.pins].map((p) => p.from), Infinity);
    const horizon = Date.now() - this.keepMs - this.epoch;
    while (this.segments.length > 1 && this.segments[0].end < horizon && this.segments[0].start < pinned) {
      fs.rm(this.segments.shift().file, { force: true }, () => {});
    }
  }

  captureGone() {
    // The segmenter ends by itself at the end of the stream; if the capture
    // never opened the pipe it would wait forever.
    setTimeout(() => this.seg.kill('SIGKILL'), this.segments.length ? 5000 : 200).unref?.();
  }

  finish() {
    if (this.ended) return;
    this.ended = true;
    this.emit('end', this.stopping ? null : this.failure());
  }

  /** Start a clip that begins `pastMs` ago (or as far back as the buffer goes). */
  clip(pastMs) {
    const pin = { from: Date.now() - pastMs - this.epoch };
    // Begin at the first keyframe after that moment: apps take the later of
    // "requested" and "reported" start as the truth.
    const seg = this.segments.find((s) => s.start >= pin.from);
    if (seg) pin.from = seg.start;
    this.pins.add(pin);
    return pin;
  }

  /** Close a clip that ends now. Resolves { filePath, duration, startTimeEpoch }. */
  async save(pin, filePath) {
    const until = Date.now() - this.epoch;
    try {
      for (const deadline = Date.now() + 8000; Date.now() < deadline && !this.ended; await sleep(50)) {
        if (this.segments.length && this.segments[this.segments.length - 1].end >= until) break;
      }
      const from = this.segments.findIndex((s) => s.start >= pin.from);
      let to = this.segments.findIndex((s) => s.end >= until);
      if (to < 0) to = this.segments.length - 1;
      if (from < 0 || to < from) throw new Error('nothing was captured in this time');
      const segs = this.segments.slice(from, to + 1);
      await remux(this.ffmpeg, [this.head, ...segs.map((seg) => seg.file)], filePath);
      return { filePath, duration: Math.round(segs[segs.length - 1].end - segs[0].start), startTimeEpoch: Math.round(this.epoch + segs[0].start) };
    } finally {
      this.release(pin);
    }
  }

  release(pin) {
    this.pins.delete(pin);
    if (this.retired && !this.pins.size) this.stop();
    if (this.disposed) this.dispose();
  }

  /** Stop and clean up as soon as no clip needs this capture any more. */
  retire() {
    this.retired = true;
    this.once('end', () => this.dispose());
    if (!this.pins.size) this.stop();
  }

  stop() {
    this.stopping = true;
    if (this.proc && this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill('SIGINT');
      setTimeout(() => this.proc.kill('SIGKILL'), 5000).unref?.();
    } else if (this.seg && !this.ended) {
      this.seg.kill('SIGKILL');
    }
  }

  /** Delete the segments once no clip needs them. */
  dispose() {
    this.disposed = true;
    if (this.dir && !this.pins.size) fs.rmSync(this.dir, { recursive: true, force: true });
  }

  /** The app is quitting: no time to wait for anything. */
  killNow() {
    this.stopping = true;
    this.pins.clear();
    this.proc?.kill('SIGKILL');
    this.seg?.kill('SIGKILL');
    this.dispose();
  }
}

module.exports = { Capture, cleanStale };
