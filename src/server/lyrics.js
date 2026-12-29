'use strict';
// Lyrics for the playing track. Zero dependencies.
//
// Where lyrics come from (best first):
//   1. a .lrc file next to the song (same name)           -> synced
//   2. lyrics embedded in the tags (LYRICS / USLT)         -> synced if they carry [mm:ss.xx] stamps, else plain
//   3. LRCLIB (https://lrclib.net), if online lookup is on -> synced when the database has it
//   3b. then, while nothing synced was found, each source that is switched on: NetEase Cloud Music, QQ Music, Musixmatch (off by default), Genius (plain only, last)
//   4. a .xml (OpenLyrics) or .txt file next to the song   -> plain
// Lyrics you add yourself (right-click the cover) are kept in the Prism data folder and win over everything. A song you marked as an instrumental is never looked up.
// Per song you can also set a timing offset and switch the online search off (lyrics-songs.json).
// A synced result always wins over a plain one, wherever it comes from.
// Online results (and misses) are cached on disk so each song is looked up at most once.
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const ff = require('./ffmpeg');
const { JsonStore } = require('./store');

const LRCLIB_ROOT = 'https://lrclib.net';
const NETEASE_ROOT = 'https://music.163.com';
const QQ_ROOT = 'https://c.y.qq.com';
const MXM_ROOT = 'https://apic-desktop.musixmatch.com';
const GENIUS_ROOT = 'https://genius.com';
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';
const CLIENT = 'Prism/1.2 (foobar2000-style player; https://lrclib.net client)';
const MISS_TTL_MS = 7 * 24 * 3600 * 1000;   // a miss is remembered for a week (the database grows over time)
const MAX_TEXT = 512 * 1024;                // lyrics files larger than this are ignored

// ---------------------------------------------------------------------------------------------
// Text decoding: UTF-8 (with/without BOM), UTF-16 (BOM), otherwise Windows-1252 / Latin-1
// ---------------------------------------------------------------------------------------------
function decodeText(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xff && buf[1] === 0xfe) return buf.subarray(2).toString('utf16le');
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const sw = Buffer.from(buf.subarray(2));
    for (let i = 0; i + 1 < sw.length; i += 2) { const t = sw[i]; sw[i] = sw[i + 1]; sw[i + 1] = t; }
    return sw.toString('utf16le');
  }
  const start = buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf ? 3 : 0;
  const body = buf.subarray(start);
  const s = body.toString('utf8');
  if (!s.includes('\ufffd')) return s;
  return body.toString('latin1');           // not valid UTF-8: legacy single-byte file
}

// ---------------------------------------------------------------------------------------------
// LRC
// ---------------------------------------------------------------------------------------------
const TS = /\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;      // [mm:ss] [mm:ss.x] [mm:ss.xx] [mm:ss.xxx] [mm:ss:xx]
const META = /^\[([a-zA-Z#]+):(.*)\]\s*$/;
const WORD_TS = /<\d{1,3}:\d{1,2}(?:[.:]\d{1,3})?>/g;       // enhanced LRC word stamps, ignored (line timing is used)

function stampSeconds(m, s, frac) {
  let f = 0;
  if (frac !== undefined && frac !== '') f = parseInt(frac, 10) / Math.pow(10, frac.length);
  return parseInt(m, 10) * 60 + parseInt(s, 10) + f;
}

/** Does this text carry LRC time stamps? */
function looksSynced(text) {
  TS.lastIndex = 0;
  return TS.test(text || '');
}

/**
 * Parses LRC text. Returns {synced, lines:[{t, text}], meta, offset}.
 *  - several stamps in front of one line are expanded (chorus lines)
 *  - the [offset:+/-ms] tag is applied (positive = lyrics appear earlier, like most players)
 *  - lines with no stamp in a stamped file are attached to nothing and ignored; in a file without any stamps all lines are kept (unsynced)
 */
function parseLrc(text) {
  const raw = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const meta = {};
  const stamped = [];
  const loose = [];
  for (const line0 of raw) {
    const line = line0.replace(/^\ufeff/, '').trimEnd();
    if (!line.trim()) continue;
    const mm = META.exec(line);
    if (mm && !/^\d/.test(mm[1])) { meta[mm[1].toLowerCase()] = mm[2].trim(); continue; }
    TS.lastIndex = 0;
    const times = [];
    let m, last = 0;
    while ((m = TS.exec(line)) !== null) {
      if (m.index !== last && times.length) break;            // stamps must be at the start of the line
      if (m.index !== last) break;
      times.push(stampSeconds(m[1], m[2], m[3]));
      last = TS.lastIndex;
    }
    if (times.length) {
      const body = line.slice(last).replace(WORD_TS, '').replace(/\s+/g, ' ').trim();
      for (const t of times) stamped.push({ t, text: body });
    } else {
      loose.push(line.replace(WORD_TS, '').trim());
    }
  }
  if (stamped.length) {
    const off = parseInt(meta.offset, 10);
    const shift = Number.isFinite(off) ? off / 1000 : 0;
    const lines = stamped
      .map((l, i) => ({ t: Math.max(0, l.t - shift), text: l.text, i }))
      .sort((a, b) => a.t - b.t || a.i - b.i)
      .map(({ t, text }) => ({ t: Math.round(t * 1000) / 1000, text }));
    return { synced: true, lines, meta, offset: Number.isFinite(off) ? off : 0 };
  }
  return { synced: false, lines: loose.map((text) => ({ t: null, text })), meta, offset: 0 };
}

function parsePlain(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n').map((l) => ({ t: null, text: l.replace(/\s+$/, '') }));
  while (lines.length && !lines[0].text.trim()) lines.shift();
  while (lines.length && !lines[lines.length - 1].text.trim()) lines.pop();
  // collapse runs of blank lines to one (a stanza break)
  const out = [];
  for (const l of lines) { if (!l.text.trim() && out.length && !out[out.length - 1].text.trim()) continue; out.push(l); }
  return { synced: false, lines: out, meta: {}, offset: 0 };
}

/** Embedded/downloaded lyrics text -> parsed (synced when stamps are present). */
function parseAny(text) {
  if (looksSynced(text)) { const r = parseLrc(text); if (r.synced) return r; }
  return parsePlain(text.replace(META, ''));
}

// ---------------------------------------------------------------------------------------------
// OpenLyrics (https://docs.openlyrics.org): <song><lyrics><verse name="v1"><lines>... <br/> ...</lines></verse></lyrics></song>
// The format has no timing, so the result is always plain text.
// ---------------------------------------------------------------------------------------------
function xmlDecode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (m, e) => {
    const k = e.toLowerCase();
    if (k === 'lt') return '<'; if (k === 'gt') return '>'; if (k === 'amp') return '&'; if (k === 'quot') return '"'; if (k === 'apos') return "'";
    const code = k[1] === 'x' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
    return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
  });
}
function parseOpenLyrics(xml) {
  const lyr = /<lyrics[\s>][\s\S]*?<\/lyrics>/i.exec(xml);
  if (!lyr) return null;
  const verses = [];
  const vre = /<verse\b[^>]*>([\s\S]*?)<\/verse>/gi;
  let vm;
  while ((vm = vre.exec(lyr[0])) !== null) {
    const lines = [];
    const lre = /<lines\b[^>]*>([\s\S]*?)<\/lines>/gi;
    let lm;
    while ((lm = lre.exec(vm[1])) !== null) {
      const text = lm[1].replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '');
      for (const l of xmlDecode(text).split('\n')) lines.push(l.trim());
    }
    if (lines.some(Boolean)) verses.push(lines.filter((l, i) => l || (i > 0 && lines[i - 1])));
  }
  if (!verses.length) return null;
  const out = [];
  verses.forEach((v, i) => { if (i) out.push({ t: null, text: '' }); v.forEach((text) => out.push({ t: null, text })); });
  let title = '';
  const tm = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(xml);
  if (tm) title = xmlDecode(tm[1].replace(/<[^>]+>/g, '')).trim();
  return { synced: false, lines: out, meta: title ? { ti: title } : {}, offset: 0 };
}

// ---------------------------------------------------------------------------------------------
// Local sources
// ---------------------------------------------------------------------------------------------
async function readSmall(file) {
  try {
    const st = await fs.promises.stat(file);
    if (!st.isFile() || st.size > MAX_TEXT) return null;
    return decodeText(await fs.promises.readFile(file));
  } catch (_) { return null; }
}

// sidecar files are matched on the song's base name, ignoring case ("Song.LRC" works too)
async function findSidecars(audioPath) {
  const dir = path.dirname(audioPath), base = path.parse(audioPath).name.toLowerCase();
  let names;
  try { names = await fs.promises.readdir(dir); } catch (_) { return {}; }
  const out = {};
  for (const n of names) {
    const p = path.parse(n);
    if (p.name.toLowerCase() !== base) continue;
    const ext = p.ext.toLowerCase();
    if (ext === '.lrc' || ext === '.xml' || ext === '.txt') out[ext.slice(1)] = path.join(dir, n);
  }
  return out;
}

async function localLyrics(track) {
  const side = await findSidecars(track.path);
  if (side.lrc) {
    const t = await readSmall(side.lrc);
    if (t) { const r = parseAny(t); if (r.lines.some((l) => l.text)) return Object.assign(r, { source: 'LRC file' }); }
  }
  // embedded tags (ffprobe exposes ID3 USLT as "lyrics" / "lyrics-xxx", Vorbis as LYRICS / UNSYNCEDLYRICS)
  try {
    const p = await ff.probeRaw(track.path);
    const tags = {};
    for (const src of [p.format && p.format.tags, ...((p.streams || []).map((s) => s.tags))]) {
      if (src) for (const k of Object.keys(src)) tags[k.toLowerCase()] = String(src[k]);
    }
    let best = null;
    for (const k of Object.keys(tags)) {
      if (!/^(lyrics|unsyncedlyrics|unsynced lyrics|uslt|lyrics-.+|syncedlyrics|lyric)$/.test(k)) continue;
      const v = tags[k];
      if (!v || !v.trim()) continue;
      const r = parseAny(v);
      if (!r.lines.some((l) => l.text)) continue;
      if (!best || (r.synced && !best.synced) || (r.synced === best.synced && r.lines.length > best.lines.length)) best = r;
    }
    if (best) {
      best.source = 'embedded in the file';
      if (best.synced) return best;
      best.pendingPlain = true;
      return keepPlain(best, side);
    }
  } catch (_) { /* unreadable tags: fall through */ }
  return keepPlain(null, side);
}

// plain candidates (embedded text, OpenLyrics, .txt) are remembered but only used if nothing better is found
async function keepPlain(embedded, side) {
  if (embedded) return embedded;
  if (side.xml) {
    const t = await readSmall(side.xml);
    const r = t && parseOpenLyrics(t);
    if (r) return Object.assign(r, { source: 'OpenLyrics file', pendingPlain: true });
  }
  if (side.txt) {
    const t = await readSmall(side.txt);
    if (t) { const r = parsePlain(t); if (r.lines.some((l) => l.text)) return Object.assign(r, { source: 'text file', pendingPlain: true }); }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// HTTP (no dependencies)
// ---------------------------------------------------------------------------------------------
/** GET/POST -> { status, text, json }. json is parsed from plain JSON and from a JSONP answer (callback({...})). Follows up to 3 redirects. */
function httpGetText(urlStr, timeoutMs = 9000, { headers = {}, method = 'GET', form = null, redirects = 3 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'http:' ? http : https;
    const h = Object.assign({ 'User-Agent': CLIENT, Accept: 'application/json, text/html;q=0.9, */*;q=0.5' }, headers);
    const data = form ? Buffer.from(form) : null;
    if (data) { h['Content-Type'] = 'application/x-www-form-urlencoded'; h['Content-Length'] = data.length; }
    const req = lib.request(u, { method, headers: h, timeout: timeoutMs }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, u).toString();
        httpGetText(next, timeoutMs, { headers, method: 'GET', redirects: redirects - 1 }).then(resolve, reject);
        return;
      }
      const chunks = []; let size = 0;
      res.on('data', (d) => { size += d.length; if (size > 8 * 1024 * 1024) { req.destroy(new Error('answer too big')); return; } chunks.push(d); });
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) {
          const m = /^\s*[\w$.]+\s*\(([\s\S]*)\)\s*;?\s*$/.exec(text);        // JSONP
          if (m) { try { json = JSON.parse(m[1]); } catch (__) { /* not json */ } }
        }
        resolve({ status: res.statusCode, text, json });
      });
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}
const httpGetJson = (urlStr, timeoutMs = 9000, opts = {}) => httpGetText(urlStr, timeoutMs, Object.assign({ headers: Object.assign({ 'Lrclib-Client': CLIENT }, opts.headers || {}) }, opts));

function fromRecord(rec, source) {
  if (!rec) return null;
  if (rec.instrumental) return { synced: false, lines: [], instrumental: true, meta: {}, offset: 0, source };
  if (rec.syncedLyrics && rec.syncedLyrics.trim()) {
    const r = parseLrc(rec.syncedLyrics);
    if (r.synced && r.lines.some((l) => l.text)) return Object.assign(r, { source });
  }
  if (rec.plainLyrics && rec.plainLyrics.trim()) return Object.assign(parsePlain(rec.plainLyrics), { source });
  return null;
}

// ---------------------------------------------------------------------------------------------
// LRCLIB: exact signature first (what a player should use), then a looser search when the album tag differs
// ---------------------------------------------------------------------------------------------
async function lrclibLookup(root, t) {
  const q = new URLSearchParams({ track_name: t.title, artist_name: t.artist || t.albumArtist });
  if (t.album) q.set('album_name', t.album);
  if (t.duration) q.set('duration', String(Math.round(t.duration)));
  const exact = await httpGetJson(`${root}/api/get?${q}`);
  if (exact.status === 200 && exact.json) { const r = fromRecord(exact.json, 'LRCLIB'); if (r) return r; }
  else if (exact.status !== 404) throw new Error('LRCLIB answered ' + exact.status);
  const s = new URLSearchParams({ track_name: t.title, artist_name: t.artist || t.albumArtist });
  const found = await httpGetJson(`${root}/api/search?${s}`);
  if (found.status !== 200 || !Array.isArray(found.json)) { if (found.status === 404) return null; throw new Error('LRCLIB answered ' + found.status); }
  const dur = t.duration || 0;
  const ok = found.json.filter((r) => !dur || !r.duration || Math.abs(r.duration - dur) <= 3);
  ok.sort((a, b) => (b.syncedLyrics ? 1 : 0) - (a.syncedLyrics ? 1 : 0));
  for (const rec of ok) { const r = fromRecord(rec, 'LRCLIB'); if (r) return r; }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Matching a search hit to our song (shared by NetEase, QQ Music, Genius)
// ---------------------------------------------------------------------------------------------
const norm = (x) => String(x || '').toLowerCase().replace(/[\(\[（【][^\)\]）】]*[\)\]）】]/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** how well a hit ({ name, artists: [names], seconds }) fits our song: 0 = not it. Title must match; artist and length sharpen it. */
function scoreHit(hit, t) {
  const want = norm(t.title), got = norm(hit && hit.name);
  if (!want || !got) return 0;
  let sc = got === want ? 10 : (got.includes(want) || want.includes(got)) && Math.min(got.length, want.length) >= 3 ? 5 : 0;
  if (!sc) return 0;
  const artists = [t.artist, t.albumArtist].map(norm).filter(Boolean);
  const names = (hit.artists || []).map(norm).filter(Boolean);
  if (artists.length && names.length) {
    const hitA = artists.some((a) => names.some((n) => n === a || n.includes(a) || a.includes(n) || a.split(' ').some((w) => w.length > 2 && n.split(' ').includes(w))));
    if (!hitA) return 0;
    sc += 4;
  }
  const dur = t.duration || 0, sd = hit.seconds || 0;
  if (dur && sd) { const d = Math.abs(dur - sd); if (d > 6) return 0; sc += d <= 2 ? 3 : 1; }
  return sc;
}
/** NetEase song record -> score (kept for the existing tests) */
function neteaseScore(song, t) {
  return scoreHit({ name: song && song.name, artists: ((song && (song.artists || song.ar)) || []).map((a) => a && a.name), seconds: ((song && (song.duration || song.dt)) || 0) / 1000 }, t);
}
const searchText = (t) => [t.title, t.artist || t.albumArtist].filter(Boolean).join(' ');

// ---------------------------------------------------------------------------------------------
// NetEase Cloud Music (music.163.com): search by "title artist", pick the result whose title, artist and length fit, read its LRC.
// ---------------------------------------------------------------------------------------------
async function neteaseLookup(root, t) {
  const headers = { 'User-Agent': BROWSER_UA, Referer: root + '/', Cookie: 'appver=2.0.2; os=pc' };
  const params = new URLSearchParams({ s: searchText(t), type: '1', limit: '12', offset: '0', total: 'true' });
  let res = await httpGetJson(`${root}/api/search/get?${params}`, 9000, { headers });
  if (!(res.json && res.json.result && Array.isArray(res.json.result.songs))) res = await httpGetJson(`${root}/api/search/get/web?csrf_token=`, 9000, { headers, method: 'POST', form: params.toString() });
  if (res.status !== 200 || !res.json) throw new Error('NetEase answered ' + res.status);
  const songs = (res.json.result && res.json.result.songs) || [];
  const ranked = songs.map((song) => ({ song, sc: neteaseScore(song, t) })).filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 3);
  let plain = null;
  for (const { song } of ranked) {
    const ly = await httpGetJson(`${root}/api/song/lyric?${new URLSearchParams({ id: String(song.id), lv: '1', kv: '1', tv: '-1' })}`, 9000, { headers });
    if (ly.status !== 200 || !ly.json) continue;
    if (ly.json.pureMusic || ly.json.nolyric) continue;
    const text = ly.json.lrc && ly.json.lrc.lyric;
    if (!text || !text.trim() || /纯音乐，请欣赏/.test(text)) continue;
    const r = parseAny(text);
    if (!r.lines.some((l) => l.text)) continue;
    r.source = 'NetEase';
    if (r.synced) return r;
    plain = plain || r;
  }
  return plain;
}

// ---------------------------------------------------------------------------------------------
// QQ Music (y.qq.com): big for Chinese music. Search, then the LRC of the best fitting song.
// ---------------------------------------------------------------------------------------------
async function qqLookup(root, t) {
  const headers = { 'User-Agent': BROWSER_UA, Referer: 'https://y.qq.com/portal/player.html' };
  const params = new URLSearchParams({ w: searchText(t), format: 'json', p: '1', n: '10', cr: '1', new_json: '1', inCharset: 'utf8', outCharset: 'utf-8' });
  const res = await httpGetText(`${root}/soso/fcgi-bin/client_search_cp?${params}`, 9000, { headers });
  if (res.status !== 200 || !res.json) throw new Error('QQ Music answered ' + res.status);
  const list = (res.json.data && res.json.data.song && res.json.data.song.list) || [];
  const ranked = list.map((s) => ({ mid: s.mid || s.songmid, sc: scoreHit({ name: s.name || s.songname, artists: (s.singer || []).map((a) => a && a.name), seconds: s.interval || 0 }, t) }))
    .filter((x) => x.sc > 0 && x.mid).sort((a, b) => b.sc - a.sc).slice(0, 3);
  let plain = null;
  for (const { mid } of ranked) {
    const ly = await httpGetText(`${root}/lyric/fcgi-bin/fcg_query_lyric_new.fcg?${new URLSearchParams({ songmid: mid, format: 'json', nobase64: '1', g_tk: '5381' })}`, 9000, { headers });
    if (ly.status !== 200 || !ly.json || typeof ly.json.lyric !== 'string') continue;
    let text = ly.json.lyric;
    if (!/[\[\n]/.test(text) && /^[A-Za-z0-9+/=\s]+$/.test(text)) text = Buffer.from(text, 'base64').toString('utf8');      // an answer that ignored nobase64
    text = xmlDecode(text);
    if (!text.trim() || /此歌曲为没有填词的纯音乐/.test(text)) continue;
    const r = parseAny(text);
    if (!r.lines.some((l) => l.text)) continue;
    r.source = 'QQ Music';
    if (r.synced) return r;
    plain = plain || r;
  }
  return plain;
}

// ---------------------------------------------------------------------------------------------
// Musixmatch (off by default): uses the desktop app's API. A token is fetched automatically, or pasted in Settings when that is refused.
// ---------------------------------------------------------------------------------------------
const MXM_APP = 'web-desktop-app-v1.0';
const MXM_FOOTER = /\*{3,}[^\n]*not for commercial use[^\n]*$/im;
async function musixmatchToken(root) {
  const res = await httpGetText(`${root}/ws/1.1/token.get?${new URLSearchParams({ app_id: MXM_APP, user_language: 'en', t: String(Date.now()) })}`, 9000, { headers: { 'User-Agent': BROWSER_UA, Cookie: 'AWSELB=0; AWSELBCORS=0' } });
  const m = res.json && res.json.message;
  const tok = m && m.body && m.body.user_token;
  if (!tok || /UpgradeOnlyUpgradeOnly/.test(tok)) throw new Error('no token (' + ((m && m.header && m.header.hint) || res.status) + ')');
  return tok;
}
async function musixmatchLookup(root, t, token) {
  const q = new URLSearchParams({ format: 'json', namespace: 'lyrics_richsynched', subtitle_format: 'lrc', app_id: MXM_APP, q_track: t.title || '', q_artist: t.artist || t.albumArtist || '', q_artists: t.artist || t.albumArtist || '', q_album: t.album || '', usertoken: token });
  if (t.duration) { q.set('q_duration', String(Math.round(t.duration))); q.set('f_subtitle_length', String(Math.round(t.duration))); }
  const res = await httpGetText(`${root}/ws/1.1/macro.subtitles.get?${q}`, 9000, { headers: { 'User-Agent': BROWSER_UA, Cookie: 'AWSELB=0; AWSELBCORS=0' } });
  const msg = res.json && res.json.message;
  if (!msg) throw new Error('Musixmatch answered ' + res.status);
  if (msg.header && msg.header.status_code === 401) throw Object.assign(new Error('token refused'), { auth: true });
  const calls = (msg.body && msg.body.macro_calls) || {};
  const get = (k) => { const c = calls[k]; return c && c.message && c.message.header && c.message.header.status_code === 200 ? c.message.body : null; };
  const tr = get('matcher.track.get');
  if (tr && tr.track && tr.track.instrumental === 1) return { synced: false, lines: [], instrumental: true, meta: {}, offset: 0, source: 'Musixmatch' };
  const sub = get('track.subtitles.get');
  const lrc = sub && sub.subtitle_list && sub.subtitle_list[0] && sub.subtitle_list[0].subtitle && sub.subtitle_list[0].subtitle.subtitle_body;
  if (lrc && lrc.trim()) { const r = parseLrc(lrc); if (r.synced && r.lines.some((l) => l.text)) return Object.assign(r, { source: 'Musixmatch' }); }
  const ly = get('track.lyrics.get');
  const body = ly && ly.lyrics && ly.lyrics.lyrics_body;
  if (body && body.trim()) { const r = parsePlain(body.replace(MXM_FOOTER, '').replace(/\.{3}\s*$/, '')); if (r.lines.some((l) => l.text)) return Object.assign(r, { source: 'Musixmatch' }); }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Genius: plain lyrics (never synced) read from the song page. Used last, only when nothing else was found.
// ---------------------------------------------------------------------------------------------
/** the text of every <div data-lyrics-container="true"> (they can contain other divs), as plain lines */
function geniusText(html) {
  const out = [];
  let from = 0;
  for (;;) {
    const at = html.indexOf('data-lyrics-container="true"', from);
    if (at < 0) break;
    const start = html.indexOf('>', at) + 1;
    let depth = 1, i = start;
    const re = /<\/?div\b[^>]*>/gi; re.lastIndex = start;
    let m;
    while ((m = re.exec(html)) !== null) { depth += m[0][1] === '/' ? -1 : 1; if (!depth) { i = m.index; break; } }
    if (depth) i = html.length;
    let part = html.slice(start, i);
    part = part.replace(/<div[^>]*data-exclude-from-selection="true"[\s\S]*?<\/div>/gi, '');       // the "N Contributors / Translations" header Genius puts inside the first container
    out.push(xmlDecode(part.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')));
    from = re.lastIndex || i + 1;
  }
  return out.join('\n').replace(/ | /g, ' ');
}
async function geniusLookup(root, t) {
  const headers = { 'User-Agent': BROWSER_UA };
  const res = await httpGetText(`${root}/api/search/multi?${new URLSearchParams({ per_page: '5', q: searchText(t) })}`, 9000, { headers });
  if (res.status !== 200 || !res.json) throw new Error('Genius answered ' + res.status);
  const secs = (res.json.response && res.json.response.sections) || [];
  const hits = [];
  for (const s of secs) for (const h of s.hits || []) if (h && h.type === 'song' && h.result && h.result.url) hits.push(h.result);
  const ranked = hits.map((r) => ({ r, sc: scoreHit({ name: r.title, artists: [r.primary_artist && r.primary_artist.name, r.artist_names].filter(Boolean) }, t) }))
    .filter((x) => x.sc > 0).sort((a, b) => b.sc - a.sc).slice(0, 2);
  for (const { r } of ranked) {
    if (r.instrumental) return { synced: false, lines: [], instrumental: true, meta: {}, offset: 0, source: 'Genius' };
    const page = await httpGetText(root + new URL(r.url).pathname, 12000, { headers: Object.assign({ Accept: 'text/html' }, headers) });
    if (page.status !== 200) continue;
    const text = geniusText(page.text);
    if (!text.trim()) continue;
    const p = parsePlain(text);
    if (p.lines.some((l) => l.text)) return Object.assign(p, { source: 'Genius' });
  }
  return null;
}

// ---------------------------------------------------------------------------------------------
// Clean-up and LRC output
// ---------------------------------------------------------------------------------------------
/** Tidies lyrics from the internet: HTML characters, repeated spaces, blank lines at the ends and in runs, zero-width junk. Synced lines keep their times. */
function tidy(r) {
  if (!r || !r.lines) return r;
  let lines = r.lines.map((l) => ({ t: l.t, text: xmlDecode(String(l.text || '')).replace(/[​‌‍﻿]/g, '').replace(/[ \t ]+/g, ' ').trim() }));
  if (r.synced) {
    // a stamped empty line is a pause (keep one); two stamped empty lines in a row say the same thing
    lines = lines.filter((l, i) => l.text || !(i > 0 && !lines[i - 1].text));
  } else {
    const out = [];
    for (const l of lines) { if (!l.text && (!out.length || !out[out.length - 1].text)) continue; out.push(l); }
    while (out.length && !out[out.length - 1].text) out.pop();
    lines = out;
  }
  return Object.assign({}, r, { lines });
}
const stamp = (sec) => { const cs = Math.max(0, Math.round(sec * 100)); const m = Math.floor(cs / 6000), s = Math.floor((cs % 6000) / 100), c = cs % 100; return `[${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}]`; };
/** A parsed result -> LRC text (synced: one stamp per line; plain: the lines as they are). `meta` adds [ar:] [ti:] [al:] [length:]. */
function toLrc(r, meta = {}) {
  const head = [];
  for (const [k, v] of [['ar', meta.artist], ['ti', meta.title], ['al', meta.album]]) if (v) head.push(`[${k}:${String(v).replace(/[\[\]\r\n]/g, ' ').trim()}]`);
  if (meta.duration) { const d = Math.round(meta.duration); head.push(`[length:${String(Math.floor(d / 60)).padStart(2, '0')}:${String(d % 60).padStart(2, '0')}]`); }
  const body = (r.lines || []).map((l) => (r.synced && l.t != null ? stamp(l.t) : '') + (l.text || ''));
  return head.concat(body).join('\n') + '\n';
}

// ---------------------------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------------------------
const SOURCES = ['lrclib', 'netease', 'qq', 'musixmatch', 'genius'];       // the order online sources are tried in
const SOURCE_NAME = { lrclib: 'LRCLIB', netease: 'NetEase', qq: 'QQ Music', musixmatch: 'Musixmatch', genius: 'Genius' };

class LyricsService {
  /** roots: { lrclib, netease, qq, musixmatch, genius } (tests stand in for the real sites; a test that gives an LRCLIB root and nothing else reaches no other site) */
  constructor({ dataDir, getSettings, lrclibRoot, neteaseRoot, roots = {} }) {
    this.getSettings = getSettings;
    this.root = (lrclibRoot || process.env.PRISM_LRCLIB_ROOT || LRCLIB_ROOT).replace(/\/$/, '');
    const stub = !!(lrclibRoot || process.env.PRISM_LRCLIB_ROOT);
    const pick = (given, real) => (given === undefined ? (stub ? null : real) : (given ? String(given).replace(/\/$/, '') : null));
    this.neRoot = pick(neteaseRoot !== undefined ? neteaseRoot : roots.netease, NETEASE_ROOT);
    this.roots = { lrclib: this.root, netease: this.neRoot, qq: pick(roots.qq, QQ_ROOT), musixmatch: pick(roots.musixmatch, MXM_ROOT), genius: pick(roots.genius, GENIUS_ROOT) };
    this.cache = new JsonStore(path.join(dataDir, 'lyrics-cache.json'), { v: 1, items: {} });
    this.cache.load();
    this.manual = new JsonStore(path.join(dataDir, 'lyrics-manual.json'), { v: 1, items: {} });       // lyrics added by hand: { trackId: raw text }
    this.manual.load();
    this.songs = new JsonStore(path.join(dataDir, 'lyrics-songs.json'), { v: 1, items: {} });          // per song: { offset (ms, + = earlier), instrumental, noSearch }
    this.songs.load();
    this.inflight = new Map();
    this.lastOnlineError = '';
    this.mxmToken = '';
    this.onFound = null;                 // (track, result) after an online find (index.js saves it to a file / the tags when that option is on)
    this.bulkState = { running: false, total: 0, done: 0, found: 0, synced: 0, saved: 0, failed: 0, stop: false, startedAt: 0 };
  }

  cfg() { return Object.assign({ online: true, netease: true, qq: true, musixmatch: false, genius: true, clean: true, skipGenres: '', mxmToken: '' }, this.getSettings().lyrics || {}); }
  neteaseOn() { return this.sourceOn('netease'); }
  sourceOn(k) { const c = this.cfg(); return !!this.roots[k] && (k === 'lrclib' ? true : c[k] !== false && (k !== 'musixmatch' || c.musixmatch === true)); }
  activeSources() { return SOURCES.filter((k) => this.sourceOn(k)); }

  /** per-song settings */
  prefs(id) { return Object.assign({ offset: 0, instrumental: false, noSearch: false }, this.songs.get().items[id] || {}); }
  setPrefs(id, patch) {
    const p = this.prefs(id);
    if (patch && 'offset' in patch) { const o = Math.round(Number(patch.offset)); p.offset = Number.isFinite(o) ? Math.max(-600000, Math.min(600000, o)) : 0; }
    if (patch && 'instrumental' in patch) p.instrumental = !!patch.instrumental;
    if (patch && 'noSearch' in patch) p.noSearch = !!patch.noSearch;
    const items = this.songs.get().items;
    if (!p.offset && !p.instrumental && !p.noSearch) delete items[id]; else items[id] = p;
    this.songs.saveSoon();
    return p;
  }

  /** save lyrics typed / pasted by the user for one song ('' removes them). Throws a readable error when the text has no lyrics. */
  setManual(id, text) {
    text = String(text || '').replace(/^﻿/, '');
    if (text.length > MAX_TEXT) throw new Error('That text is too long to be lyrics.');
    const items = this.manual.get().items;
    if (!text.trim()) delete items[id];
    else {
      const r = parseAny(text);
      if (!r.lines.some((l) => l.text)) throw new Error('No lyrics found in that text.');
      items[id] = text;
      const p = this.prefs(id); if (p.instrumental) this.setPrefs(id, { instrumental: false });       // lyrics you add mean the song is not an instrumental
    }
    this.manual.saveNow();
  }

  online() { return this.cfg().online !== false; }
  /** genres listed in "Never search online for these genres" (comma separated, case ignored) */
  skipped(track) {
    const list = String(this.cfg().skipGenres || '').split(/[,;]/).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!list.length || !track.genre) return false;
    const g = String(track.genre).toLowerCase();
    return list.some((x) => g === x || g.split(/\s*[\/;,]\s*/).includes(x));
  }

  /** @returns {Promise<{id, found, source, synced, instrumental, lines, meta, offset, prefs, ...}>} */
  get(track, { refresh = false } = {}) {
    const key = track.id + (refresh ? ':r' : '');
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = this._get(track, refresh).then((r) => this._finish(track, r)).finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  /** the song's own offset is applied to the times here (positive = lines come earlier, like the LRC [offset:] tag) */
  _finish(track, r) {
    const p = this.prefs(track.id);
    r.prefs = p;
    r.userOffset = p.offset;
    if (p.offset && r.synced && r.lines) r.lines = r.lines.map((l) => ({ t: Math.max(0, Math.round((l.t - p.offset / 1000) * 1000) / 1000), text: l.text }));
    return r;
  }

  async _get(track, refresh) {
    const base = { id: track.id, found: false, source: '', synced: false, instrumental: false, lines: [], meta: {}, onlineEnabled: this.online(), error: '', manual: false, skipped: '' };
    const pr = this.prefs(track.id);
    if (pr.instrumental) return Object.assign(base, { found: true, instrumental: true, source: 'marked by you', markedInstrumental: true });
    const mine = this.manual.get().items[track.id];
    if (mine) {
      const r = parseAny(mine);
      if (r.lines.some((l) => l.text)) return Object.assign(base, this._pack(Object.assign(r, { source: 'added by you' })), { manual: true, manualText: mine });
    }
    const local = await localLyrics(track);
    if (local && local.synced) return Object.assign(base, this._pack(local));

    let online = null, error = '';
    const skip = pr.noSearch ? 'song' : this.skipped(track) ? 'genre' : '';
    if (skip) base.skipped = skip;
    if (!skip && this.online() && track.title && (track.artist || track.albumArtist)) {
      const srcs = this.activeSources();
      const ck = `${track.id}|${track.mtime || 0}|${srcs.join(',')}`;
      const hit = this.cache.get().items[ck];
      const fresh = hit && (hit.miss ? Date.now() - hit.at < MISS_TTL_MS : true);
      if (hit && fresh && !refresh) online = hit.miss ? null : hit.result;
      else {
        const r = await this._search(track, srcs);
        online = r.result;
        if (!r.failed.length) {
          this.cache.get().items[ck] = online ? { at: Date.now(), result: online } : { at: Date.now(), miss: true };
          this._trim();
          this.cache.saveSoon();
          this.lastOnlineError = '';
        } else if (!(online && online.synced)) {                // not cached: retried next time
          error = `Could not reach ${r.failed.map((f) => f.split(' (')[0]).join(' / ')} (${r.failed[0].replace(/^[^(]*\(|\)$/g, '')}). Showing what is available offline.`;
          this.lastOnlineError = r.failed[0];
          if (hit && !hit.miss && !online) online = hit.result;
        }
        if (online && this.onFound) { try { if (await this.onFound(track, online)) base.saved = true; } catch (_) { /* saving is a bonus */ } }
      }
    }
    if (online && (online.synced || online.instrumental)) return Object.assign(base, this._pack(online), { error });
    const pick = local || online;
    if (pick) return Object.assign(base, this._pack(pick), { error });
    return Object.assign(base, { error });
  }

  /**
   * Lyrics for a song that is not in the library (the phone's lyrics widget: whatever plays in Spotify, Samsung Music...): the online sources,
   * in the same order, cached like the library's. meta: { title, artist, album, duration }.
   */
  async lookup(meta) {
    const base = { found: false, source: '', synced: false, instrumental: false, lines: [], meta: {}, onlineEnabled: this.online(), error: '' };
    const t = { id: '', title: String(meta.title || '').trim(), artist: String(meta.artist || '').trim(), album: String(meta.album || '').trim(), duration: Number(meta.duration) || 0 };
    if (!this.online() || !t.title || !t.artist) return base;
    const srcs = this.activeSources();
    const ck = `ext|${t.artist.toLowerCase()}|${t.title.toLowerCase()}|${Math.round(t.duration)}|${srcs.join(',')}`;
    const hit = this.cache.get().items[ck];
    if (hit && (hit.miss ? Date.now() - hit.at < MISS_TTL_MS : true)) return hit.miss ? base : Object.assign(base, this._pack(hit.result));
    const key = 'ext:' + ck;
    if (!this.inflight.has(key)) {
      this.inflight.set(key, this._search(t, srcs).then((r) => {
        if (!r.failed.length) { this.cache.get().items[ck] = r.result ? { at: Date.now(), result: r.result } : { at: Date.now(), miss: true }; this._trim(); this.cache.saveSoon(); }
        return r;
      }).finally(() => this.inflight.delete(key)));
    }
    const r = await this.inflight.get(key);
    return r.result ? Object.assign(base, this._pack(r.result)) : Object.assign(base, { error: r.failed.length ? 'Could not reach ' + r.failed[0] : '' });
  }

  /** tries the online sources in order and stops at synced lyrics (or an instrumental); remembers the best plain answer on the way */
  async _search(track, srcs) {
    const failed = [];
    const attempt = async (k, fn) => { try { return await fn(); } catch (e) { failed.push(`${SOURCE_NAME[k]} (${e.message})`); return null; } };
    const run = {
      lrclib: () => lrclibLookup(this.roots.lrclib, track),
      netease: () => neteaseLookup(this.roots.netease, track),
      qq: () => qqLookup(this.roots.qq, track),
      genius: () => geniusLookup(this.roots.genius, track),
      musixmatch: async () => {
        const c = this.cfg();
        let tok = String(c.mxmToken || '').trim() || this.mxmToken;
        if (!tok) tok = this.mxmToken = await musixmatchToken(this.roots.musixmatch);
        try { return await musixmatchLookup(this.roots.musixmatch, track, tok); }
        catch (e) {
          if (!e.auth || c.mxmToken) throw e;
          this.mxmToken = await musixmatchToken(this.roots.musixmatch);           // the automatic token expired: one new try
          return musixmatchLookup(this.roots.musixmatch, track, this.mxmToken);
        }
      },
    };
    let best = null;
    for (const k of srcs) {
      if (k === 'genius' && best) continue;                   // Genius has plain lyrics only: asked only when nothing at all was found
      let r = await attempt(k, run[k]);
      if (!r) continue;
      if (this.cfg().clean !== false) r = tidy(r);
      if (r.instrumental || r.synced) return { result: r, failed };
      if (!best && r.lines && r.lines.some((l) => l.text)) best = r;
    }
    return { result: best, failed };
  }

  _pack(r) {
    return { found: true, source: r.source || '', synced: !!r.synced, instrumental: !!r.instrumental, lines: r.lines || [], meta: r.meta || {} };
  }

  _trim() {
    const items = this.cache.get().items, keys = Object.keys(items);
    if (keys.length <= 4000) return;
    keys.sort((a, b) => items[a].at - items[b].at);
    for (const k of keys.slice(0, keys.length - 3500)) delete items[k];
  }

  /**
   * Looks up lyrics for many songs, one after the other, in the background (Bulk search). Uses the normal lookup (cache, sources, saving).
   * The state is in this.bulkState; a new call while one runs adds nothing and returns the running state.
   */
  bulk(tracks) {
    const st = this.bulkState;
    if (st.running) return st;
    Object.assign(st, { running: true, total: tracks.length, done: 0, found: 0, synced: 0, saved: 0, failed: 0, stop: false, startedAt: Date.now(), finishedAt: 0 });
    (async () => {
      for (const t of tracks) {
        if (st.stop) break;
        try {
          const r = await this.get(t);
          if (r.found) st.found++;
          if (r.synced) st.synced++;
          if (r.error) st.failed++;
          if (r.saved) st.saved++;
        } catch (_) { st.failed++; }
        st.done++;
        await new Promise((res) => setTimeout(res, 120));          // be gentle with the free services
      }
      st.running = false; st.finishedAt = Date.now();
    })();
    return st;
  }

  flush() { this.cache.saveNow(); this.manual.saveNow(); this.songs.saveNow(); }
}

module.exports = { LyricsService, parseLrc, parsePlain, parseAny, parseOpenLyrics, decodeText, looksSynced, findSidecars, localLyrics, lrclibLookup, neteaseLookup, neteaseScore,
  qqLookup, musixmatchLookup, musixmatchToken, geniusLookup, geniusText, scoreHit, tidy, toLrc, SOURCES };
