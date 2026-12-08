'use strict';
// Discord Rich Presence: shows the song you are listening to on your Discord profile ("Listening to Prism").
// Talks to the Discord desktop app over its local IPC pipe (\\?\pipe\discord-ipc-N on Windows, a Unix socket elsewhere). No dependencies, nothing goes over the internet from here.
//
// The protocol: frames of [opcode int32 LE][length int32 LE][JSON]. Opcode 0 = handshake {v:1, client_id}, 1 = a command / an event, 2 = close, 3 = ping, 4 = pong.
// After the handshake Discord answers with the READY event; then SET_ACTIVITY commands change what is shown.
// Discord needs an "application" (any name; its name is the "Listening to ..." text). Users create one for free at discord.com/developers and paste its Application ID.
const net = require('net');
const path = require('path');

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

function pipePaths(platform = process.platform, env = process.env) {
  if (platform === 'win32') return Array.from({ length: 10 }, (_, i) => `\\\\?\\pipe\\discord-ipc-${i}`);
  const base = env.XDG_RUNTIME_DIR || env.TMPDIR || env.TMP || env.TEMP || '/tmp';
  const dirs = [base, path.join(base, 'app', 'com.discordapp.Discord'), path.join(base, 'snap.discord')];      // normal, Flatpak, Snap
  const out = [];
  for (const d of dirs) for (let i = 0; i < 10; i++) out.push(path.join(d, `discord-ipc-${i}`));
  return out;
}

function encode(op, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const h = Buffer.alloc(8); h.writeInt32LE(op, 0); h.writeInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}
/** pulls whole frames out of `buf`: { frames: [{op, data}], rest } */
function decode(buf) {
  const frames = [];
  let o = 0;
  while (buf.length - o >= 8) {
    const op = buf.readInt32LE(o), len = buf.readInt32LE(o + 4);
    if (len < 0 || len > 1 << 20) throw new Error('bad frame');
    if (buf.length - o - 8 < len) break;
    let data = null; try { data = JSON.parse(buf.toString('utf8', o + 8, o + 8 + len)); } catch (_) { /* ignore */ }
    frames.push({ op, data });
    o += 8 + len;
  }
  return { frames, rest: buf.subarray(o) };
}

const clip = (s, n = 128) => { s = String(s || '').replace(/\s+/g, ' ').trim(); if (s.length < 2) s = s ? s + '  ' : ''; return s.length > n ? s.slice(0, n - 1) + '…' : s; };
/** "{title}" / "{artist}" / "{album}" / "{year}" / "{albumArtist}" in a template -> text */
function fill(tpl, t) { return String(tpl || '').replace(/\{(title|artist|album|year|albumArtist|genre)\}/g, (_, k) => (t && t[k] != null ? String(t[k]) : '')).replace(/\s+([·\-–—|])\s*$/u, '').replace(/^\s*([·\-–—|])\s+/u, '').trim(); }

/**
 * The Discord activity for a playback state, or null when nothing should be shown.
 * st: { track: {title, artist, album, year, albumArtist, duration}, playing, position, at (ms clock when position was read) }
 * cfg: { showPaused, time: 'elapsed' | 'remaining' | 'off', details, state, largeImage, coverUrl }
 */
function buildActivity(st, cfg = {}, now = Date.now()) {
  if (!st || !st.track) return null;
  if (!st.playing && !cfg.showPaused) return null;
  const t = st.track;
  const details = clip(fill(cfg.details || '{title}', t) || t.title || 'Unknown song');
  const state = clip(fill(cfg.state || 'by {artist}', t)) || undefined;
  const a = { type: 2, details, ...(state && state.trim() !== 'by' ? { state } : {}) };          // type 2 = "Listening to"
  const pos = Math.max(0, Number(st.position) || 0), dur = Math.max(0, Number(t.duration) || 0), at = st.at || now;
  if (st.playing && cfg.time !== 'off') {
    const start = Math.round(at - pos * 1000);
    if (cfg.time === 'remaining' && dur) a.timestamps = { end: start + Math.round(dur * 1000) };
    else a.timestamps = dur ? { start, end: start + Math.round(dur * 1000) } : { start };            // start + end: Discord draws a progress bar
  }
  const assets = {};
  const img = cfg.coverUrl || cfg.largeImage;
  if (img) { assets.large_image = String(img).slice(0, 300); if (t.album) assets.large_text = clip(t.album); }
  if (!st.playing) { assets.small_text = 'Paused'; if (cfg.pausedImage) assets.small_image = cfg.pausedImage; }
  if (Object.keys(assets).length) a.assets = assets;
  return a;
}

class DiscordPresence {
  constructor({ connect = (p) => net.createConnection(p), paths = pipePaths(), log = () => {}, retryMs = 15000, pid = process.pid } = {}) {
    this.connectFn = connect; this.paths = paths; this.log = log; this.retryMs = retryMs; this.pid = pid;
    this.sock = null; this.ready = false; this.clientId = ''; this.wanted = null; this.sent = ''; this.buf = Buffer.alloc(0);
    this.enabled = false; this.timer = null; this.nonce = 0; this.connecting = false; this.user = null;
  }

  /** turn it on / off, or change the Application ID */
  configure({ enabled, clientId }) {
    const id = String(clientId || '').trim();
    const changed = id !== this.clientId;
    this.enabled = !!enabled && /^\d{15,22}$/.test(id);
    this.clientId = id;
    if (!this.enabled || changed) this._drop();
    if (this.enabled) this._ensure();
  }

  /** what to show (null = clear) */
  set(activity) {
    this.wanted = activity || null;
    if (this.ready) this._push();
    else if (this.enabled && this.wanted) this._ensure();
  }

  status() { return { enabled: this.enabled, connected: this.ready, user: this.user, clientId: this.clientId }; }

  _ensure() {
    if (this.sock || this.connecting || !this.enabled) return;
    this.connecting = true;
    this._tryPath(0);
  }
  _tryPath(i) {
    if (!this.enabled) { this.connecting = false; return; }
    if (i >= this.paths.length) { this.connecting = false; this._retry(); return; }
    let s;
    try { s = this.connectFn(this.paths[i]); } catch (_) { this._tryPath(i + 1); return; }
    let opened = false;
    const fail = () => { if (opened) return; s.removeAllListeners(); try { s.destroy(); } catch (_) { /* ignore */ } this._tryPath(i + 1); };
    s.once('error', fail);
    s.once('connect', () => {
      opened = true; s.removeListener('error', fail);
      this.connecting = false; this.sock = s; this.buf = Buffer.alloc(0);
      s.on('data', (d) => this._data(d));
      s.on('error', (e) => { this.log('discord: ' + e.message); });
      s.on('close', () => { if (this.sock === s) { this.sock = null; this.ready = false; this.sent = ''; this._retry(); } });
      s.write(encode(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
    });
  }
  _data(d) {
    this.buf = Buffer.concat([this.buf, d]);
    let r;
    try { r = decode(this.buf); } catch (e) { this.log('discord: ' + e.message); this._drop(); return; }
    this.buf = r.rest;
    for (const f of r.frames) {
      if (f.op === OP.PING) { this.sock.write(encode(OP.PONG, f.data || {})); continue; }
      if (f.op === OP.CLOSE) { this.log('discord closed the connection: ' + JSON.stringify(f.data)); this._drop(); this._retry(); return; }
      if (f.op !== OP.FRAME || !f.data) continue;
      if (f.data.evt === 'READY') { this.ready = true; this.user = f.data.data && f.data.data.user ? f.data.data.user.username || null : null; this.sent = 'null'; this._push(); }       // (a fresh connection shows nothing: no need to clear it)
      else if (f.data.evt === 'ERROR') this.log('discord error: ' + JSON.stringify(f.data.data));
    }
  }
  _push() {
    if (!this.sock || !this.ready) return;
    const key = JSON.stringify(this.wanted);
    if (key === this.sent) return;
    this.sent = key;
    this.sock.write(encode(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: this.pid, activity: this.wanted || null }, nonce: String(++this.nonce) }));
  }
  _retry() {
    clearTimeout(this.timer);
    if (!this.enabled) return;
    this.timer = setTimeout(() => { this.timer = null; this._ensure(); }, this.retryMs);
    if (this.timer.unref) this.timer.unref();
  }
  _drop() {
    clearTimeout(this.timer); this.timer = null;
    const s = this.sock; this.sock = null; this.ready = false; this.sent = '';
    if (s) { try { s.removeAllListeners('close'); s.end(encode(OP.CLOSE, {})); s.destroy(); } catch (_) { /* ignore */ } }
  }
  close() { this.enabled = false; this._drop(); }
}

module.exports = { DiscordPresence, buildActivity, encode, decode, pipePaths, fill, OP };
