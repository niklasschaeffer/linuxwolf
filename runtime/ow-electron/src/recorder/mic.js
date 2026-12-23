'use strict';
// Microphones for a recording.
//
// Apps mute the microphone while they record (push-to-talk) with
// updateAudioDevice({ name, volume: 0 }). The capture programs cannot change
// a source's volume while they run, so each microphone gets its own virtual
// source (PulseAudio/PipeWire "remap source") that Linuxwolf can mute without
// touching the real one, which voice chat may be using.

const childProcess = require('child_process');
const log = require('../log');
const { which, run } = require('./util');

let seq = 0;

class Mics {
  constructor() {
    this.list = []; // { name, volume, module, source }
  }

  /** inputs: OBS audio inputs. Returns them with `id` pointing at the virtual source. */
  async open(inputs) {
    if (!inputs.length || !which('pactl')) return inputs;
    const out = [];
    for (const input of inputs) {
      let master = input.id.replace(/^device:/, '');
      if (master === 'default_input') master = (await run('pactl', ['get-default-source'])).stdout.trim();
      const source = `linuxwolf_mic_${process.pid}_${++seq}`;
      const args = ['load-module', 'module-remap-source', `master=${master}`, `source_name=${source}`, 'source_properties=device.description=Linuxwolf-recording'];
      if (input.mono) args.push('channels=1', 'channel_map=mono');
      const r = master ? await run('pactl', args) : { ok: false, stderr: 'no default source' };
      if (!r.ok) {
        log(`[recorder] microphone "${input.name}" is recorded directly, push-to-talk cannot mute it: ${r.stderr.trim()}`);
        out.push(input);
        continue;
      }
      const mic = { name: input.name, module: r.stdout.trim(), source };
      this.list.push(mic);
      await this.apply(mic, input.volume ?? 1);
      out.push({ ...input, id: source });
    }
    return out;
  }

  async apply(mic, volume) {
    if (volume > 0) await run('pactl', ['set-source-volume', mic.source, `${Math.round(volume * 100)}%`]);
    const r = await run('pactl', ['set-source-mute', mic.source, volume > 0 ? '0' : '1']);
    if (!r.ok) throw new Error(`could not mute the microphone: ${r.stderr.trim()}`);
  }

  async setVolume(name, volume) {
    const mics = this.list.filter((m) => m.name === name);
    if (!mics.length && volume === 0) throw new Error(`the microphone "${name}" cannot be muted while recording`);
    for (const m of mics) await this.apply(m, volume);
  }

  /** Synchronous, so it also works while the app quits. */
  close() {
    for (const m of this.list.splice(0)) {
      try {
        childProcess.execFileSync('pactl', ['unload-module', m.module], { timeout: 2000, stdio: 'ignore' });
      } catch {}
    }
  }
}

module.exports = { Mics };
