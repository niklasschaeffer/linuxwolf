'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const backend = require('../src/recorder/backend');
const { Recorder } = require('../src/recorder');
const { coverFromSources, localImage, renderCover } = require('../src/recorder/chat-overlay');
const { cleanStale } = require('../src/recorder/buffer');
const { which, sleep } = require('../src/recorder/util');
const { tmpdir } = require('./helpers');

const INFO = `section=system_info
display_server|wayland
section=gpu_info
vendor|nvidia
section=video_codecs
h264
h264_software
hevc
av1
section=capture_options
DP-1|2560x1440
`;

test('GPU encoders get their OBS names', () => {
  assert.deepEqual(backend.encodersFromInfo(backend.parseInfo(INFO)), ['obs_nvenc_h264_tex', 'obs_nvenc_hevc_tex', 'obs_nvenc_av1_tex', 'obs_x264']);
  assert.deepEqual(backend.encodersFromInfo(backend.parseInfo(INFO.replace('nvidia', 'amd').replace('\nav1', ''))), ['h264_texture_amf', 'h265_texture_amf', 'obs_x264']);
  assert.deepEqual(backend.encodersFromInfo({}), []);
});

const box = { name: 'chat-overlay-background', type: 'Color', properties: { color: '#000000FF', width: 362, height: 215, transform: { positionX: -1, positionY: 505 } } };

test('chat overlay: Archon\'s picture, a custom picture, a colour', () => {
  const archon = { name: 'chat-overlay', type: 'Image', properties: { path: 'https://x/chat.jpg', transform: { positionX: -220, positionY: 212, cropLeft: 220 } } };
  const custom = { name: 'chat-overlay', type: 'Image', properties: { path: '/home/a/b.png', transform: { positionX: 10, positionY: 20, boundsType: 'ScaleOuter', boundsWidth: 300, boundsHeight: 100 } } };
  const color = { name: 'chat-overlay', type: 'Color', properties: { color: '#12abEFFF', width: 30, height: 20, transform: { positionX: 1, positionY: 2 } } };
  assert.deepEqual(coverFromSources([{ name: 'game' }, box, archon]), { x: 0, y: 505, width: 362, height: 215, color: '000000', image: 'https://x/chat.jpg', fit: 'center' });
  assert.deepEqual(coverFromSources([custom]), { x: 10, y: 20, width: 300, height: 100, color: '000000', image: '/home/a/b.png', fit: 'cover' });
  assert.deepEqual(coverFromSources([color]), { x: 1, y: 2, width: 30, height: 20, color: '12abEF', image: null, fit: 'center' });
  assert.equal(coverFromSources([{ name: 'game' }]), null);
});

test('chat overlay picture: downloads are cached, an old copy survives an outage', async () => {
  const dir = path.join(tmpdir(), 'cache');
  let calls = 0;
  const fetch = async () => (++calls === 1 ? new Response('picture') : new Response('', { status: 503 }));
  const file = await localImage('https://x/a.jpg', { dir, fetch });
  assert.equal(fs.readFileSync(file, 'utf8'), 'picture');
  await localImage('https://x/a.jpg', { dir, fetch });
  assert.equal(calls, 1);
  fs.utimesSync(file, 1, 1);
  assert.equal(await localImage('https://x/a.jpg', { dir, fetch }), file);
  assert.equal(calls, 2);
  await assert.rejects(localImage('https://x/other.jpg', { dir, fetch }), /503/);
  assert.equal(await localImage('/some/file.png', { dir, fetch }), '/some/file.png');
});

test('track bit masks become one source list per track', () => {
  assert.deepEqual(backend.audioTracks([{ id: 'spk', tracks: 3 }, { id: 'mic', tracks: 5 }]), [['spk', 'mic'], ['spk'], ['mic']]);
  assert.deepEqual(backend.audioTracks([]), []);
});

test('gpu-screen-recorder arguments', () => {
  const o = { target: 'DP-1', width: 1920, height: 1080, fps: 60, cursor: true, encoder: { type: 'h265_texture_amf', cqp: 26 }, tracks: [['default_output', 'app:Discord'], ['default_input']] };
  const args = backend.gsrArgs(o, '/tmp/x', { plugin: '/p.so' }).join(' ');
  for (const part of ['-w DP-1', '-s 1920x1080', '-f 60', '-k hevc', '-q very_high', '-keyint 1', '-a default_output|app:Discord -a default_input', '-p /p.so', '-o /tmp/x']) {
    assert.ok(args.includes(part), `${part} in ${args}`);
  }
  assert.ok(!args.includes('-encoder cpu'));
  assert.ok(backend.gsrArgs({ ...o, encoder: { type: 'obs_x264', crf: 26 } }, '/tmp/x').join(' ').includes('-k h264 -encoder cpu'));
});

test('without a recorder program the error says what to install', async () => {
  const bin = tmpdir();
  assert.match((await backend.detect({ PATH: bin, DISPLAY: ':0' })).error, /ffmpeg/);
  for (const n of ['ffmpeg', 'ffprobe']) fs.writeFileSync(path.join(bin, n), '#!/bin/sh\n', { mode: 0o755 });
  assert.match((await backend.detect({ PATH: bin, DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' })).error, /gpu-screen-recorder/);
  assert.equal((await backend.detect({ PATH: bin, DISPLAY: ':0' })).kind, 'x11');
  fs.writeFileSync(path.join(bin, 'gpu-screen-recorder'), '#!/bin/sh\n', { mode: 0o755 });
  assert.equal((await backend.detect({ PATH: bin, WAYLAND_DISPLAY: 'wayland-0' })).kind, 'gsr');
});

test('only folders of dead processes are cleaned up', () => {
  const root = tmpdir();
  for (const n of ['.linuxwolf-999999999-a', `.linuxwolf-${process.pid}-b`, 'my-video']) fs.mkdirSync(path.join(root, n));
  cleanStale(root);
  assert.deepEqual(fs.readdirSync(root).sort(), [`.linuxwolf-${process.pid}-b`, 'my-video']);
});

// Stands in for gpu-screen-recorder: answers its queries and "records" a test picture.
const FAKE_GSR = `#!/bin/sh
echo "$@" >> "$FAKE_LOG"
case "$1" in
  --info) printf '%s' "$FAKE_INFO"; exit 0 ;;
  --help) echo "usage: [-ffmpeg-opts <opts>] [-p <plugin_path>]"; exit 0 ;;
  --list-monitors) echo "DP-1|320x240"; exit 0 ;;
  --list-*) exit 0 ;;
esac
echo "cover=$LINUXWOLF_COVER" >> "$FAKE_LOG"
for out; do :; done
exec ffmpeg -nostdin -loglevel error -y -re -f lavfi -i testsrc=s=320x240:r=30 -c:v libx264 -preset ultrafast -tune zerolatency -g 30 -f matroska -live 1 -cluster_time_limit 100 -flush_packets 1 "$out"
`;

const noVideo = !which('ffmpeg') || !which('ffprobe') || !which('cc') ? 'needs ffmpeg and a C compiler' : false;

test('chat overlay picture is opaque and exactly as big as the box', { skip: noVideo }, async () => {
  const dir = tmpdir();
  const out = path.join(dir, 'o.rgba');
  const png = (name, filter) => execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', filter, '-frames:v', '1', path.join(dir, name)]);
  png('red.png', 'color=red:s=40x40');
  png('clear.png', 'color=white@0:s=40x40,format=rgba');
  const at = (x, y, w) => [...fs.readFileSync(out).subarray((y * w + x) * 4, (y * w + x) * 4 + 4)];
  const isRed = ([r, g, b, a]) => r > 240 && g < 15 && b < 15 && a === 255;

  // Original size, centred: too wide for the box, not high enough.
  assert.equal(await renderCover({ width: 20, height: 60, color: '000000', image: path.join(dir, 'red.png'), fit: 'center' }, { out }), out);
  assert.deepEqual(at(10, 2, 20), [0, 0, 0, 255]);
  assert.ok(isRed(at(0, 30, 20)));
  // Scaled to fill.
  await renderCover({ width: 100, height: 50, color: '000000', image: path.join(dir, 'red.png'), fit: 'cover' }, { out });
  assert.ok(isRed(at(0, 0, 100)) && isRed(at(99, 49, 100)));
  // See-through pictures still hide the chat.
  await renderCover({ width: 40, height: 40, color: '000000', image: path.join(dir, 'clear.png'), fit: 'cover' }, { out });
  assert.deepEqual(at(20, 20, 40), [0, 0, 0, 255]);
  // No picture: the plain box is used.
  assert.equal(await renderCover({ width: 40, height: 40, color: '000000', image: path.join(dir, 'missing.png'), fit: 'cover' }, { out }), null);
});

test('the game\'s monitor is recorded, unless the app or LINUXWOLF_CAPTURE chose one', async () => {
  const bin = path.join(tmpdir(), 'gsr');
  fs.writeFileSync(bin, '#!/bin/sh\necho "DP-1|2560x1440"; echo "HDMI-A-1|1920x1080"\n', { mode: 0o755 });
  const b = { kind: 'gsr', cmd: [bin] };
  const gameOutput = async () => 'HDMI-A-1';
  assert.deepEqual(await backend.captureTarget(b, { monitorId: 'DP-1', gameOutput, env: {} }), { target: 'DP-1', auto: false });
  assert.deepEqual(await backend.captureTarget(b, { monitorId: 'gone', gameOutput, env: {} }), { target: 'HDMI-A-1', auto: true });
  assert.equal((await backend.captureTarget(b, { env: {} })).auto, true);
  assert.deepEqual(await backend.captureTarget(b, { monitorId: 'DP-1', gameOutput, env: { LINUXWOLF_CAPTURE: 'portal' } }), { target: 'portal', auto: false });
});

test('replay buffer: clip from the past, saved as mp4', { skip: noVideo, timeout: 60000 }, async () => {
  const dir = tmpdir();
  const saved = { ...process.env };
  fs.writeFileSync(path.join(dir, 'gpu-screen-recorder'), FAKE_GSR, { mode: 0o755 });
  Object.assign(process.env, { PATH: `${dir}:${process.env.PATH}`, FAKE_LOG: path.join(dir, 'log'), FAKE_INFO: INFO, XDG_DATA_HOME: path.join(dir, 'data') });
  delete process.env.LINUXWOLF_RECORDER;
  delete process.env.LINUXWOLF_CAPTURE;
  const r = new Recorder({ isGameRunning: () => true });
  try {
    const info = await r.queryInformation();
    assert.equal(info.video.defaultEncoder, 'obs_nvenc_h264_tex');
    assert.equal(info.monitors[0].id, 'DP-1');

    const events = [];
    for (const e of ['replays-started', 'replays-stopped']) r.on(e, (a) => events.push([e, a.error]));
    const root = path.join(dir, 'replays');
    await r.startReplays({ rootFolder: root, bufferSecond: 5 }, {
      videoSettings: { baseWidth: 320, baseHeight: 240, fps: 30 },
      videoEncoderSettings: { type: 'obs_nvenc_h264_tex', cqp: 26 },
      sources: [{ name: 'chat-overlay-background', properties: { width: 100, height: 50, transform: { positionX: 0, positionY: 190 } } }],
    });
    const calls = fs.readFileSync(process.env.FAKE_LOG, 'utf8');
    assert.match(calls, /-w DP-1 .*-p \S+gsr-chat-cover\.so/);
    assert.match(calls, /cover=0,190,100,50,320,240/);

    await sleep(4000);
    const wanted = Date.now() - 3000;
    const video = await new Promise((resolve, reject) => {
      r.captureReplay({ fileName: 'temp_1', pastDuration: 3000, timeout: 60000 }, resolve).then((h) => h.stopAfter(1000), reject);
    });
    assert.equal(video.error, undefined);
    assert.ok(video.startTimeEpoch - wanted > -300 && video.startTimeEpoch - wanted < 1500, `starts ${video.startTimeEpoch - wanted} ms after the wanted time`);
    const seconds = Number(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', path.join(root, 'temp_1.mp4')], { encoding: 'utf8' }));
    assert.ok(Math.abs(seconds * 1000 - video.duration) < 200, `${seconds} s, reported ${video.duration} ms`);
    assert.ok(seconds >= 2 && seconds <= 6, `${seconds} s`);

    await r.stopReplays();
    assert.deepEqual(events, [['replays-started', undefined], ['replays-stopped', undefined]]);
    assert.deepEqual(fs.readdirSync(root), ['temp_1.mp4']);
  } finally {
    r.shutdown();
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
});
