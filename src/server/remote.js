'use strict';
// Phone remote: an opt-in second web server on the home network (Settings > Connect), protected by a password.
// The phone opens http://<this PC>:<port>/ and gets a small remote page: what is playing, play / pause / skip, seek, volume, the queue, search + play.
//
// Why a separate server: the main server only listens on 127.0.0.1 and trusts its own page. This one listens on every network interface, so it serves
// ONLY the remote page and a few remote routes, and every route except the page and the login needs a token (got with the password).
//
// Playback lives in the Prism window, not in this process, so commands are relayed to the window (an event stream it keeps open on the main server)
// and the window reports what it is doing (PUT /api/remote/state). Zero dependencies.
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { JsonStore } = require('./store');

const TOKEN_DAYS = 60;
const MAX_FAILS = 6, FAIL_WINDOW_MS = 60 * 1000;          // per address: this many wrong passwords a minute, then wait
// Public files the remote page uses (the same colour engine and font as the Prism window: the phone gets exactly the same themes)
const PUBLIC = { '/js/color.js': ['js/color.js', 'text/javascript; charset=utf-8'], '/js/lyriclogic.js': ['js/lyriclogic.js', 'text/javascript; charset=utf-8'],
  '/js/vizlib.js': ['js/vizlib.js', 'text/javascript; charset=utf-8'], '/js/milkdrop.js': ['js/milkdrop.js', 'text/javascript; charset=utf-8'], '/fonts/montserrat-latin.woff2': ['fonts/montserrat-latin.woff2', 'font/woff2'], '/fonts/montserrat-latin-ext.woff2': ['fonts/montserrat-latin-ext.woff2', 'font/woff2'] };
/** the window's colour settings, as theme.js styleOf() reads them (the phone builds the same theme from the same cover) */
function lookOf(settings) {
  const a = (settings && settings.appearance) || {};
  let colors = a.colors === 'vivid' ? 'vivid' : a.colors === 'super' ? 'super' : a.colors === 'mono' ? 'mono' : 'standard';
  if (settings && settings.dynamicColors === false) colors = 'mono';
  const LOOK = { flat: 'flat', pastel: 'pastel', glass: 'glass', frost: 'frost', liquid: 'flat' };
  const look = colors === 'mono' ? 'flat' : LOOK[a.look] || 'flat';
  const amt = Number(a.blurAmount), fade = Number(a.fade);
  const ly = (settings && settings.lyrics) || {};
  return { colors, look, blur: colors !== 'mono' && a.blur === 'cover' ? 'cover' : 'off', blurAmount: amt === 0 || amt === 2 ? amt : 1, square: !!a.square, outlines: a.outlines !== false,
    autoLight: colors !== 'mono' && !!a.autoLight, fade: Number.isFinite(fade) && fade >= 0 && fade <= 3 ? fade : 0.6,
    lyPast: ['dim', 'faint', 'bright'].includes(ly.past) ? ly.past : 'dim', lyFade: ly.fade !== false };       // how sung lyric lines look (Settings › Lyrics)
}
/**
 * Stream mode: can the phone play this file as it is? `can` = what the phone's browser says it plays (mp3, aac, alac, flac, vorbis, opus, wav).
 * Returns that codec, or '' (then the phone gets a lossless WAV made by ffmpeg). Songs from a cue sheet, surround files and anything odd are always converted.
 */
function phoneCodec(t, can) {
  if (!t || t.cue || t.sacd || (t.channels || 2) > 2) return '';
  const ext = path.extname(t.path || '').toLowerCase(), c = t.codecName || '';
  let k = '';
  if (c === 'mp3' && ext === '.mp3') k = 'mp3';
  else if (c === 'aac' && ['.m4a', '.m4b', '.mp4', '.aac'].includes(ext)) k = 'aac';
  else if (c === 'alac' && ['.m4a', '.m4b', '.mp4'].includes(ext)) k = 'alac';
  else if (c === 'flac' && ext === '.flac') k = 'flac';
  else if (c === 'vorbis' && ['.ogg', '.oga'].includes(ext)) k = 'vorbis';
  else if (c === 'opus' && ['.opus', '.ogg'].includes(ext)) k = 'opus';
  else if (/^pcm_(s16le|s24le)$/.test(c) && ['.wav', '.wave'].includes(ext)) k = 'wav';
  return k && can && can.has(k) ? k : '';
}
const QUEUE_MAX = 400;
const PHONE_CMDS = new Set(['playpause', 'play', 'pause', 'next', 'prev', 'seek', 'playId', 'handback']);   // the Prism window -> the phone that streams
const PHONE_GONE_MS = 90 * 1000;                 // a streaming phone that has not been heard of for this long has stopped (closed, out of range)
const tokKey = (t) => crypto.createHash('sha256').update(t).digest('hex');
/** the phone's view of a song (rev: changes when the file does, for the cover colours) */
const ALL_CODECS = new Set(['mp3', 'aac', 'alac', 'flac', 'vorbis', 'opus', 'wav']);
/** the kbps of the lossless stream: the file itself (k: its codec, if a phone can play it as it is) or the WAV made on the PC (wk) */
function streamInfo(t) {
  const k = phoneCodec(t, ALL_CODECS), dur = t.duration || 0;
  const kbps = t.bitrate > 0 ? t.bitrate : t.size && dur ? Math.round((t.size * 8) / dur / 1000) : 1411;
  const isDsd = (t.codecName || '').startsWith('dsd_');
  let rate = isDsd ? 88200 : t.sampleRate || 44100; if (rate > 96000) rate = rate % 44100 === 0 ? 88200 : 96000;
  const bits = !isDsd && t.bits > 0 && t.bits <= 16 ? 16 : 24;
  return { k, kbps, wk: Math.round((rate * Math.min(2, t.channels || 2) * bits) / 1000) };
}
/** the phone's view of a song (rev: changes when the file does, for the cover colours; k / kbps / wk: what streaming it costs) */
const brief = (t) => Object.assign({ id: t.id, title: t.title || '', artist: t.artist || t.albumArtist || '', album: t.album || '', duration: t.duration || 0, rev: `${t.mtime || 0}` }, streamInfo(t));
const LOSSY = new Set([320, 192, 128]);
const PROBE = crypto.randomBytes(1024 * 1024);       // incompressible bytes for the phone's speed check
const COMMANDS = new Set(['playpause', 'play', 'pause', 'next', 'prev', 'stop', 'seek', 'volume', 'mute', 'order', 'playIndex', 'playTracks', 'enqueue', 'handoff']);

/** 'scrypt$<salt hex>$<hash hex>' for a password */
function hashPassword(pw, salt = crypto.randomBytes(16)) {
  const h = crypto.scryptSync(String(pw), salt, 32, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${h.toString('hex')}`;
}
function checkPassword(pw, stored) {
  const m = /^scrypt\$([0-9a-f]+)\$([0-9a-f]{64})$/.exec(String(stored || ''));
  if (!m) return false;
  const want = Buffer.from(m[2], 'hex');
  const got = crypto.scryptSync(String(pw || ''), Buffer.from(m[1], 'hex'), 32, { N: 16384, r: 8, p: 1 });
  return crypto.timingSafeEqual(want, got);
}
/** the addresses of this PC on the home network (for "open this on your phone") */
function lanAddresses(ifaces = os.networkInterfaces()) {
  const out = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    for (const a of list || []) {
      if (a.internal || a.family !== 'IPv4' && a.family !== 4) continue;
      if (/^169\.254\./.test(a.address)) continue;                                   // no DHCP answer: not reachable
      out.push({ name, address: a.address, private: /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address) });
    }
  }
  return out.sort((a, b) => (b.private ? 1 : 0) - (a.private ? 1 : 0));
}

class RemoteService {
  /**
   * @param o.dataDir, o.getSettings, o.library (get, list), o.coverFor(track, size) -> {buf, type} | null, o.uiDir (for remote.html), o.host ('0.0.0.0'; tests use 127.0.0.1),
   *   o.lyrics(track) -> lyrics as /api/lyrics gives them, o.audio(req, res, track, original) streams a song, o.played(track, startedSec) / o.nowPlaying(track) (stream mode)
   */
  constructor(o) {
    this.o = o;
    this.tokens = new JsonStore(path.join(o.dataDir, 'remote-tokens.json'), { v: 1, items: {} });
    this.tokens.load();
    this.server = null; this.port = 0; this.error = '';
    this.state = { track: null, playing: false, position: 0, duration: 0, at: 0, volume: 1, muted: false, order: 'default', queue: [], queueStart: 0, index: -1, playlist: '' };
    this.ui = new Set();               // event streams of Prism windows (commands go to them)
    this.fails = new Map();
    this.seq = 0;
    this.phone = null; this.phoneTimer = 0; this.phoneCmds = [];   // the phone that plays in Stream mode (the window shows what it plays)
    this.vizSubs = new Set();                                       // phones showing a visualiser in Remote mode (the window sends its analysis)
    this.lossyOk = null;                                            // can ffmpeg make the MP3 stream (asked once)
  }
  cfg() { return Object.assign({ enabled: false, port: 17614, passHash: '', control: true, stream: true }, this.o.getSettings().remote || {}); }

  /** start / stop / move the listener to match the settings */
  async apply() {
    const c = this.cfg();
    const want = c.enabled && c.passHash ? Math.max(1024, Math.min(65535, Number(c.port) || 17614)) : 0;
    if (this.lossyOk == null && this.o.lossy) { this.lossyOk = false; Promise.resolve(this.o.lossy()).then((v) => { this.lossyOk = !!v; }, () => {}); }
    if (want === this.port && this.server) return this.info();
    await this.stop();
    if (!want) { this.error = c.enabled && !c.passHash ? 'Set a password first.' : ''; return this.info(); }
    const srv = http.createServer((req, res) => this._handle(req, res).catch((e) => { try { send(res, 500, { error: e.message }); } catch (_) { /* gone */ } }));
    try {
      await new Promise((resolve, reject) => { srv.once('error', reject); srv.listen(want, this.o.host || '0.0.0.0', resolve); });
      srv.on('error', (e) => { this.error = e.message; });
      this.server = srv; this.port = srv.address().port; this.error = '';
    } catch (e) {
      this.error = e.code === 'EADDRINUSE' ? `Port ${want} is in use by another program: pick another one.` : e.message;
      try { srv.close(); } catch (_) { /* ignore */ }
    }
    return this.info();
  }
  async stop() {
    const s = this.server; this.server = null; this.port = 0;
    if (s) await new Promise((r) => { s.close(() => r()); if (s.closeAllConnections) s.closeAllConnections(); });
  }
  info() {
    const c = this.cfg();
    return { enabled: !!c.enabled, running: !!this.server, port: this.port || Number(c.port) || 17614, hasPassword: !!c.passHash, error: this.error,
      addresses: lanAddresses().map((a) => ({ name: a.name, url: `http://${a.address}:${this.port || c.port}/` })), devices: Object.keys(this.tokens.get().items).length, windows: this.ui.size };
  }
  /** forget every phone (they have to type the password again) */
  logoutAll() { this.tokens.set({ v: 1, items: {} }); this.tokens.saveNow(); }

  // ---------------------------------------------------------------- the Prism window side (called by the main server)
  setState(st) {
    if (!st || typeof st !== 'object') return;
    const t = st.track && typeof st.track === 'object' ? st.track : null;
    this.state = {
      track: t ? { id: String(t.id || ''), title: String(t.title || ''), artist: String(t.artist || ''), album: String(t.album || ''), duration: Number(t.duration) || 0, hasCover: !!t.hasCover } : null,
      playing: !!st.playing, position: Number(st.position) || 0, at: Date.now(), volume: Math.max(0, Math.min(1, Number(st.volume))), muted: !!st.muted,
      order: String(st.order || 'default'), playlist: String(st.playlist || ''), index: Number.isInteger(st.index) ? st.index : -1,
      // a window of the playlist around the song that plays (queueStart = where it starts in the playlist; index counts from the playlist's top)
      queue: (Array.isArray(st.queue) ? st.queue : []).slice(0, QUEUE_MAX).map((q) => ({ id: String(q.id || ''), title: String(q.title || ''), artist: String(q.artist || ''), duration: Number(q.duration) || 0 })),
      queueStart: Number.isInteger(st.queueStart) && st.queueStart > 0 ? st.queueStart : 0,
      qv: '',
      seq: ++this.seq,
    };
    this.state.qv = crypto.createHash('sha1').update(`${this.state.playlist}|${this.state.queueStart}|${this.state.queue.map((x) => x.id + x.title).join(',')}`).digest('base64url').slice(0, 12);
  }
  /** the window's event stream (GET /api/remote/events on the main server) */
  addWindow(res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
    res.write(': hello\n\n');
    if (this.phone) res.write(`data: ${JSON.stringify({ cmd: 'phone', state: this._phoneOut() })}\n\n`);
    if (this.vizSubs.size) res.write(`data: ${JSON.stringify({ cmd: 'viz', on: true })}\n\n`);
    this.ui.add(res);
    const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) { /* gone */ } }, 25000);
    res.on('close', () => { clearInterval(ping); this.ui.delete(res); });
  }
  _toWindows(cmd) {
    const line = `data: ${JSON.stringify(cmd)}\n\n`;
    for (const r of this.ui) { try { r.write(line); } catch (_) { /* gone */ } }
    return this.ui.size;
  }

  // ---------------------------------------------------------------- Stream mode: the window shows what the phone plays, and can steer it
  _phoneOut() { const p = this.phone; return p ? { id: p.id, position: p.playing ? p.position + (Date.now() - p.at) / 1000 : p.position, playing: p.playing, duration: p.duration, pc: p.pc } : null; }
  _phoneAlive() {
    clearTimeout(this.phoneTimer);
    if (this.phone) this.phoneTimer = setTimeout(() => { this.phone = null; this.phoneCmds = []; this._toWindows({ cmd: 'phone', state: null }); }, PHONE_GONE_MS);
  }
  /** a command from the window for the phone that streams (it gets it with its next /r/state, within a second); false when no phone streams */
  toPhone(c) {
    if (!this.phone || !c || !PHONE_CMDS.has(c.cmd)) return false;
    const out = { cmd: c.cmd };
    if (c.cmd === 'seek' || c.cmd === 'playId') out.position = Math.max(0, Number(c.position) || 0);
    if (c.cmd === 'playId') { if (typeof c.id !== 'string' || !this.o.library.get(c.id)) return false; out.id = c.id; }
    this.phoneCmds.push(out); if (this.phoneCmds.length > 20) this.phoneCmds.shift();
    return true;
  }
  /** the window's visualiser analysis (a small binary frame), passed on to the phones that show a visualiser */
  pushViz(buf) {
    if (!this.vizSubs.size || !buf || !buf.length || buf.length > 8192) return;
    const line = `data: ${Buffer.from(buf).toString('base64')}\n\n`;
    for (const r of this.vizSubs) { try { r.write(line); } catch (_) { /* gone */ } }
  }

  // ---------------------------------------------------------------- the phone side
  _token(req, q) {
    const h = req.headers.authorization || '';
    const t = /^Bearer\s+([A-Za-z0-9_-]{20,})$/.exec(h) ? h.slice(7).trim() : q.get('t') || '';
    if (!t) return null;
    const items = this.tokens.get().items, e = items[crypto.createHash('sha256').update(t).digest('hex')];
    if (!e) return null;
    if (Date.now() - e.at > TOKEN_DAYS * 86400000) return null;
    return e;
  }
  _raw(req, q) { const h = req.headers.authorization || ''; return /^Bearer\s+/.test(h) ? h.replace(/^Bearer\s+/, '').trim() : q.get('t') || ''; }
  _limited(ip) {
    const now = Date.now(), f = (this.fails.get(ip) || []).filter((x) => now - x < FAIL_WINDOW_MS);
    this.fails.set(ip, f);
    return f.length >= MAX_FAILS;
  }

  async _handle(req, res) {
    const u = new URL(req.url, 'http://x'), p = u.pathname, q = u.searchParams;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (p === '/' || p === '/index.html') {
      const file = path.join(this.o.uiDir, 'remote.html');
      const buf = await fs.promises.readFile(file);
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Frame-Options': 'DENY',
        'Content-Security-Policy': "default-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'unsafe-inline' 'self'; script-src 'unsafe-inline' 'self'; connect-src 'self'; frame-ancestors 'none'" });
      return res.end(buf);
    }
    if (PUBLIC[p]) {
      try {
        const [f, type] = PUBLIC[p];
        const buf = await fs.promises.readFile(path.join(this.o.uiDir, f));
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': f.startsWith('fonts') ? 'max-age=604800' : 'no-cache', 'Content-Length': buf.length });
        return res.end(buf);
      } catch (_) { return send(res, 404, { error: 'not found' }); }
    }
    if (p === '/icon.png' || p === '/icon.svg') {
      try { const buf = await fs.promises.readFile(path.join(this.o.uiDir, p.slice(1))); res.writeHead(200, { 'Content-Type': p.endsWith('png') ? 'image/png' : 'image/svg+xml', 'Cache-Control': 'max-age=86400' }); return res.end(buf); } catch (_) { return send(res, 404, { error: 'not found' }); }
    }
    if (p === '/r/login') {
      if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
      const ip = req.socket.remoteAddress || '?';
      if (this._limited(ip)) return send(res, 429, { error: 'Too many wrong passwords. Wait a minute.' });
      const b = await body(req);
      if (!checkPassword(b.password, this.cfg().passHash)) { this.fails.get(ip).push(Date.now()); return send(res, 401, { error: 'Wrong password.' }); }
      const tok = crypto.randomBytes(24).toString('base64url');
      const items = this.tokens.get().items;
      items[crypto.createHash('sha256').update(tok).digest('hex')] = { at: Date.now(), name: String(b.device || req.headers['user-agent'] || 'phone').slice(0, 80) };
      const keys = Object.keys(items); if (keys.length > 30) { keys.sort((a, c) => items[a].at - items[c].at); for (const k of keys.slice(0, keys.length - 30)) delete items[k]; }
      this.tokens.saveSoon();
      return send(res, 200, { token: tok });
    }
    const tok = this._token(req, q);
    if (!tok) return send(res, 401, { error: 'Log in first.' });
    const c = this.cfg();
    switch (p) {
      case '/r/state': {
        const s = this.state;
        const mine = this.phone && this.phone.key === tokKey(this._raw(req, q));
        const phoneCmds = mine ? this.phoneCmds.splice(0) : [];
        const pos = s.playing ? s.position + (Date.now() - s.at) / 1000 : s.position;
        const t = s.track && this.o.library.get(s.track.id);
        // the playlist only when it changed since the phone's last look (qv): a long playlist every second is a lot for a slow Wi-Fi
        const same = q.get('qv') && q.get('qv') === s.qv;
        const queue = same ? null : s.queue.map((x) => { const lt = this.o.library.get(x.id); return lt ? Object.assign(brief(lt), { title: x.title || lt.title || '', artist: x.artist }) : x; });
        if (this.lossyOk == null && this.o.lossy) { this.lossyOk = false; Promise.resolve(this.o.lossy()).then((v) => { this.lossyOk = !!v; }, () => {}); }
        return send(res, 200, Object.assign({}, s, { queue, position: s.track ? Math.min(pos, s.track.duration || pos) : 0, windows: this.ui.size, control: c.control !== false,
          stream: c.stream !== false, lossy: !!this.lossyOk, appearance: lookOf(this.o.getSettings()), coverRev: t ? `${t.mtime || 0}` : '', phoneCmds,
          track: s.track && t ? Object.assign({}, s.track, streamInfo(t)) : s.track }));
      }
      case '/r/cmd': {
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
        if (c.control === false) return send(res, 403, { error: 'This remote can only watch (Settings > Connect).' });
        const b = await body(req);
        if (!COMMANDS.has(b.cmd)) return send(res, 400, { error: 'unknown command' });
        const cmd = { cmd: b.cmd };
        if (b.cmd === 'seek') cmd.position = Math.max(0, Number(b.position) || 0);
        if (b.cmd === 'volume') cmd.volume = Math.max(0, Math.min(1, Number(b.volume) || 0));
        if (b.cmd === 'order') cmd.order = String(b.order || '');
        if (b.cmd === 'playIndex') cmd.index = Math.max(0, Math.floor(Number(b.index) || 0));
        if (b.cmd === 'handoff') {                 // the phone gives the music back: { ids, index, position, play, plIndex (the same song's place in the window's playlist, if it came from there) }
          cmd.ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 2000).filter((id) => typeof id === 'string' && this.o.library.get(id));
          if (!cmd.ids.length) return send(res, 400, { error: 'no songs' });
          cmd.index = Math.max(0, Math.min(cmd.ids.length - 1, Math.floor(Number(b.index) || 0)));
          cmd.position = Math.max(0, Number(b.position) || 0); cmd.play = b.play !== false;
          if (Number.isInteger(b.plIndex) && b.plIndex >= 0) cmd.plIndex = b.plIndex;
        }
        if (b.cmd === 'playTracks' || b.cmd === 'enqueue') {
          cmd.ids = (Array.isArray(b.ids) ? b.ids : []).slice(0, 500).filter((id) => typeof id === 'string' && this.o.library.get(id));
          if (!cmd.ids.length) return send(res, 400, { error: 'no songs' });
        }
        const n = this._toWindows(cmd);
        if (!n) return send(res, 409, { error: 'The Prism window is not open.' });
        return send(res, 200, { ok: true });
      }
      case '/r/search': {
        const words = String(q.get('q') || '').toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6);
        if (!words.length) return send(res, 200, { tracks: [] });
        const out = [];
        for (const t of this.o.library.list()) {
          const hay = `${t.title || ''} ${t.artist || ''} ${t.albumArtist || ''} ${t.album || ''}`.toLowerCase();
          if (words.every((w) => hay.includes(w))) { out.push(brief(t)); if (out.length >= 150) break; }
        }
        return send(res, 200, { tracks: out });
      }
      case '/r/cover': {
        const t = this.o.library.get(q.get('id') || '');
        if (!t) return send(res, 404, { error: 'unknown track' });
        const size = Math.max(64, Math.min(800, Number(q.get('size')) || 400));
        const r = await this.o.coverFor(t, size).catch(() => null);
        if (!r || !r.buf) { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': r.type || 'image/jpeg', 'Cache-Control': 'private, max-age=3600', 'Content-Length': r.buf.length });
        return res.end(r.buf);
      }
      case '/r/palette': {                         // the cover's palette as the window measured it (null: the phone measures the cover itself)
        const t = this.o.library.get(q.get('id') || '');
        if (!t) return send(res, 404, { error: 'unknown track' });
        return send(res, 200, { palette: this.o.palette ? this.o.palette(t, q.get('vivid') === '1') : null });
      }
      case '/r/backdrop': {                        // the blurred cover behind the page (the same picture the window shows, made once by the server)
        const t = this.o.library.get(q.get('id') || '');
        if (!t || !this.o.backdrop) { res.writeHead(404); return res.end(); }
        return this.o.backdrop(req, res, t, q);
      }
      case '/r/lyrics': {                          // the song's lyrics, exactly as the window shows them (same sources, same per-song timing)
        const t = this.o.library.get(q.get('id') || '');
        if (!t) return send(res, 404, { error: 'unknown track' });
        if (!this.o.lyrics) return send(res, 200, { found: false });
        return send(res, 200, await this.o.lyrics(t, { refresh: q.get('refresh') === '1' }));
      }
      case '/r/probe': {                           // the phone's speed check: up to 1 MB of bytes that cannot be compressed
        const n = Math.max(1, Math.min(PROBE.length, Number(q.get('n')) || 262144));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': n, 'Cache-Control': 'no-store' });
        return res.end(PROBE.subarray(0, n));
      }
      case '/r/lyricsfor': {                       // the phone's lyrics widget: lyrics for whatever plays on the phone (any music app)
        const meta = { title: q.get('title') || '', artist: q.get('artist') || '', album: q.get('album') || '', duration: Number(q.get('duration')) || 0 };
        if (!meta.title) return send(res, 400, { error: 'title needed' });
        if (!this.o.lyricsFor) return send(res, 200, { found: false });
        return send(res, 200, await this.o.lyricsFor(meta));
      }
      case '/r/tracks': {                          // songs by id (stream mode fills in what it needs to play them)
        const ids = String(q.get('ids') || '').split(',').filter(Boolean).slice(0, 500);
        return send(res, 200, { tracks: ids.map((id) => this.o.library.get(id)).filter(Boolean).map(brief) });
      }
      case '/r/audio': {                           // stream mode: the song itself for the phone to play (the token comes in the address: <audio> cannot send headers)
        if (c.stream === false) return send(res, 403, { error: 'Streaming to phones is off (Settings › Connect).' });
        const t = this.o.library.get(q.get('id') || '');
        if (!t || !this.o.audio) return send(res, 404, { error: 'unknown track' });
        if (t.sacd) return send(res, 415, { error: 'Songs from an SACD image can only play on the PC.' });
        const can = new Set(String(q.get('can') || '').split(',').filter(Boolean));
        if (this.phone && this.phone.key === tokKey(this._raw(req, q))) this._phoneAlive();    // still streaming (its timers may sleep while the screen is off)
        // starting in the middle (switching to Stream, resuming): a FLAC / ALAC file makes the phone search for the place with several requests,
        // the WAV made on the PC jumps there with one (lossless all the same), so that song comes as the WAV
        const kbps = Number(q.get('q'));
        if (LOSSY.has(kbps) && this.lossyOk) return this.o.audio(req, res, t, false, kbps);        // slow network: a constant-bitrate MP3
        const k = q.get('orig') !== '0' ? phoneCodec(t, can) : '';
        return this.o.audio(req, res, t, !!k && !(q.get('mid') === '1' && (k === 'flac' || k === 'alac')));
      }
      case '/r/phone': {                           // Stream mode: what the phone plays (the Prism window shows it, as if it played it, without sound)
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
        if (c.stream === false) return send(res, 403, { error: 'Streaming to phones is off (Settings › Connect).' });
        const b = await body(req), key = tokKey(this._raw(req, q));
        const t = b.active && this.o.library.get(String(b.id || ''));
        if (!t) {
          if (this.phone && this.phone.key === key) { this.phone = null; this.phoneCmds = []; this._phoneAlive(); this._toWindows({ cmd: 'phone', state: null }); }
          return send(res, 200, { ok: true });
        }
        if (this.phone && this.phone.key !== key) this.phoneCmds = [];       // another phone took over
        this.phone = { key, id: t.id, position: Math.max(0, Number(b.position) || 0), playing: !!b.playing, duration: Number(b.duration) || t.duration || 0,
          pc: Number.isInteger(b.pc) && b.pc >= 0 ? b.pc : null, at: Date.now() };
        this._phoneAlive();
        return send(res, 200, { ok: true, windows: this._toWindows({ cmd: 'phone', state: this._phoneOut() }) });
      }
      case '/r/viz': {                             // Remote mode: the window's visualiser analysis, about 20 frames a second (an event stream)
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': hello\n\n');
        this.vizSubs.add(res);
        if (this.vizSubs.size === 1) this._toWindows({ cmd: 'viz', on: true });
        const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (_) { /* gone */ } }, 25000);
        res.on('close', () => { clearInterval(ping); this.vizSubs.delete(res); if (!this.vizSubs.size) this._toWindows({ cmd: 'viz', on: false }); });
        return undefined;
      }
      case '/r/nowplaying': case '/r/played': {    // stream mode: what the phone plays counts like a play on the PC (play count, history, scrobbling)
        if (req.method !== 'POST') return send(res, 405, { error: 'POST only' });
        if (c.stream === false) return send(res, 403, { error: 'Streaming to phones is off (Settings › Connect).' });
        const b = await body(req);
        const t = this.o.library.get(String(b.id || ''));
        if (!t) return send(res, 404, { error: 'unknown track' });
        if (p === '/r/nowplaying') { if (this.o.nowPlaying) this.o.nowPlaying(t); return send(res, 200, { ok: true }); }
        const started = Math.floor(Number(b.started) || Date.now() / 1000);
        return send(res, 200, { ok: true, stats: this.o.played ? this.o.played(t, Math.min(started, Math.floor(Date.now() / 1000))) : null });
      }
      case '/r/logout': { const items = this.tokens.get().items; for (const k of Object.keys(items)) if (items[k] === tok) delete items[k]; this.tokens.saveSoon(); return send(res, 200, { ok: true }); }
      default: return send(res, 404, { error: 'not found' });
    }
  }
  flush() { this.tokens.saveNow(); }
  async close() { clearTimeout(this.phoneTimer); for (const r of this.vizSubs) { try { r.end(); } catch (_) { /* gone */ } } this.vizSubs.clear(); await this.stop(); }
}

function send(res, status, obj) {
  const b = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': b.length, 'Cache-Control': 'no-store' });
  res.end(b);
}
function body(req, max = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let n = 0;
    req.on('data', (d) => { n += d.length; if (n > max) { reject(new Error('too big')); req.destroy(); return; } chunks.push(d); });
    req.on('end', () => { try { resolve(n ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch (_) { resolve({}); } });
    req.on('error', reject);
  });
}

module.exports = { RemoteService, hashPassword, checkPassword, lanAddresses, phoneCodec, lookOf, streamInfo };
