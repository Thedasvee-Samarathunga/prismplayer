// Audio engine facade: one object the rest of the UI talks to, backed by either the browser engine (Web Audio, shared mode)
// or the native engine (WASAPI exclusive/shared through the prism-audio helper). Both are gapless and have the same EQ.
import { emit } from './state.js';
import { WebEngine } from './engine-web.js';
import { NativeEngine } from './engine-native.js';

let outputCfg = { mode: 'web', webDeviceId: '', deviceId: '', matchRate: true, bits: 0, bufferMs: 0 };
let impl = null;
let phone = null;        // a PhoneEngine while the phone plays in Stream mode (the window shows the song, silently; see connect.js)
let volume = 0.8, muted = false, eq = { enabled: false, preamp: 0, gains: new Array(10).fill(0) };

function make(kind) {
  const e = kind === 'native'
    ? new NativeEngine(emit, () => ({ mode: outputCfg.mode, deviceId: outputCfg.deviceId, bits: Number(outputCfg.bits) || 0, bufferMs: Number(outputCfg.bufferMs) || 0, matchRate: outputCfg.matchRate !== false, dsd: outputCfg.dsd || null }))
    : new WebEngine(emit);
  e.setVolume(volume, muted); e.setEq(eq);
  if (kind === 'web') e.sinkId = outputCfg.webDeviceId || '';
  return e;
}
const wantedKind = () => (outputCfg.mode === 'exclusive' || outputCfg.mode === 'shared' ? 'native' : 'web');
const cur = () => phone || impl || (impl = make(wantedKind()));

/**
 * Stands in for the engine while the phone plays (Stream mode): no sound here, but everything that follows the engine (now playing, the time,
 * the lyrics, the colours, Discord) shows what the phone plays. What you do in the window (play / pause / seek / another song) goes to the phone.
 * send(cmd) -> the phone (POST /api/remote/tophone).
 */
export class PhoneEngine {
  constructor(emit, send) {
    this.emit = emit; this.send = send; this.kind = 'phone';
    this.track = null; this.tag = ''; this._playing = false; this.pos = 0; this.posAt = 0; this.dur = 0;
    this.syncing = false;                // true while the window follows the phone (nothing is sent back)
    this.timer = setInterval(() => { if (this._playing) this.emit('engine:time', { pos: this.position, dur: this.duration }); }, 250);
  }
  get graph() { return null; }
  get playing() { return this._playing; }
  get position() { const p = this._playing ? this.pos + (performance.now() - this.posAt) / 1000 : this.pos; return this.duration ? Math.min(p, this.duration) : p; }
  get duration() { return this.dur || (this.track ? this.track.duration : 0); }
  /** the phone's report: { position, playing, duration } */
  sync(s) {
    const was = this._playing;
    this.pos = Math.max(0, Number(s.position) || 0); this.posAt = performance.now(); this._playing = !!s.playing;
    if (s.duration > 0) this.dur = s.duration;
    if (was !== this._playing) this.emit('engine:state', this._playing ? 'playing' : 'paused');
    this.emit('engine:time', { pos: this.position, dur: this.duration });
  }
  load(track, { autoplay = true, startAt = 0, tag = '' } = {}) {
    this.track = track; this.tag = tag; this.dur = 0; this.pos = startAt || 0; this.posAt = performance.now(); this._playing = !!autoplay;
    if (!this.syncing) this.send({ cmd: 'playId', id: track.id, position: startAt || 0 });            // a song picked in the window plays on the phone
    this.emit('engine:trackstart', { id: track.id, tag });
    this.emit('engine:state', autoplay ? 'playing' : 'paused');
    return Promise.resolve();
  }
  play() { this._playing = true; this.posAt = performance.now(); this.send({ cmd: 'play' }); this.emit('engine:state', 'playing'); return Promise.resolve(); }
  pause() { this.pos = this.position; this._playing = false; this.send({ cmd: 'pause' }); this.emit('engine:state', 'paused'); return Promise.resolve(); }
  toggle() { return this._playing ? this.pause() : this.play(); }
  stop() { return this.pause(); }
  seek(t) { this.pos = Math.max(0, t); this.posAt = performance.now(); this.send({ cmd: 'seek', position: this.pos }); this.emit('engine:time', { pos: this.pos, dur: this.duration }); }
  reloadHere() { return Promise.resolve(); }
  setNext() { return Promise.resolve(); }
  analysis() { return null; }
  info() { return { kind: 'phone', rate: 0, bits: 0, label: 'Playing on your phone (Stream mode)' }; }
  setVolume() {} setEq() {} async setSink() {}
  close() { clearInterval(this.timer); }
}

export const engine = {
  get impl() { return cur(); },
  get kind() { return cur().kind; },
  get graph() { return cur().graph; },
  get track() { const e = phone || impl; return e ? e.track : null; },
  get playing() { const e = phone || impl; return e ? e.playing : false; },
  get position() { const e = phone || impl; return e ? e.position : 0; },
  get duration() { const e = phone || impl; return e ? e.duration : 0; },
  get output() { return outputCfg; },

  load: (t, o) => cur().load(t, o),
  play: () => cur().play(),
  pause: () => cur().pause(),
  toggle: () => cur().toggle(),
  stop: () => { const e = phone || impl; return e ? e.stop() : undefined; },
  seek: (t) => cur().seek(t),
  reloadHere: (g) => { const e = phone || impl; return e ? e.reloadHere(g) : undefined; },
  setNext: (s) => cur().setNext(s),
  analysis: () => { const e = phone || impl; return e ? e.analysis() : null; },
  info: () => cur().info(),

  setVolume(v, m) { volume = v; muted = m; if (impl) impl.setVolume(v, m); },     // (kept for the real output while the phone plays)
  setEq(e) { eq = e; if (impl) impl.setEq(e); },

  // returns true when the output was switched to another engine / device (the caller restarts the current track)
  async useOutput(out) {
    const prev = outputCfg;
    outputCfg = Object.assign({}, outputCfg, out);
    const kindChanged = !!impl && impl.kind !== wantedKind();
    const nativeChanged = impl && impl.kind === 'native' && ['mode', 'deviceId', 'bits', 'bufferMs', 'matchRate'].some((k) => prev[k] !== outputCfg[k]);
    const sinkChanged = impl && impl.kind === 'web' && prev.webDeviceId !== outputCfg.webDeviceId;
    if (kindChanged) {
      const old = impl; impl = null;
      old.stop(); old.close && old.close();
      impl = make(wantedKind());
      return true;
    }
    if (sinkChanged) { await impl.setSink(outputCfg.webDeviceId); return false; }
    return !!nativeChanged;
  },

  get onPhone() { return !!phone; },
  /** Stream mode: the phone plays and this window only shows it (send(cmd) steers the phone); off: back to the real output (paused) */
  usePhone(on, send) {
    if (on && !phone) { if (impl) { try { impl.pause(); } catch (_) { /* ignore */ } } phone = new PhoneEngine(emit, send); return phone; }
    if (!on && phone) { phone.close(); phone = null; }
    return phone;
  },

  // exclusive output failed (device busy / format refused): continue with the browser engine
  fallbackToWeb() {
    outputCfg = Object.assign({}, outputCfg, { mode: 'web' });
    if (impl) { impl.stop(); impl.close && impl.close(); }
    impl = make('web');
    emit('output-fallback');
  },
};
