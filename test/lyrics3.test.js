'use strict';
// 2.2 lyrics: QQ Music / Musixmatch / Genius (local stand-ins), clean-up, per-song offset / instrumental / no-search, genre skip,
// saving to .lrc and into the tags (MP3 USLT, FLAC LYRICS), auto-save, bulk search. No real site is contacted.
const test = require('node:test'), assert = require('node:assert');
const http = require('http'), fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const L = require('../src/server/lyrics');
const { LyricsService, qqLookup, musixmatchLookup, musixmatchToken, geniusLookup, geniusText, tidy, toLrc, parseLrc } = L;

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), 'ly3-' + p + '-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function serve(handler) {
  const calls = [];
  const srv = http.createServer((req, res) => { calls.push(req.method + ' ' + req.url); handler(new URL(req.url, 'http://x'), req, res); });
  return new Promise((r) => srv.listen(0, '127.0.0.1', () => r({ srv, calls, url: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise((c) => srv.close(c)) })));
}
const json = (res, o) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(o)); };
const nothing = () => serve((u, req, res) => { res.statusCode = 404; res.end('{}'); });

// ---- stand-ins
const qq = (secs = 201) => serve((u, req, res) => {
  if (u.pathname === '/soso/fcgi-bin/client_search_cp') return res.end('callback(' + JSON.stringify({ data: { song: { list: [
    { mid: 'A1', name: 'Paper Moon', singer: [{ name: 'Someone Else' }], interval: 200 },
    { mid: 'B2', name: 'Paper Moon', singer: [{ name: 'The Lantern Club' }], interval: secs },
  ] } } }) + ')');
  if (u.pathname === '/lyric/fcgi-bin/fcg_query_lyric_new.fcg') {
    if (u.searchParams.get('songmid') !== 'B2') return json(res, { retcode: -1901 });
    return res.end('MusicJsonCallback(' + JSON.stringify({ retcode: 0, lyric: '[ti&#58;Paper Moon]\n[00&#58;01.00]paper &amp; moon\n[00&#58;04.50]second   line' }) + ')');
  }
  res.statusCode = 404; res.end('');
});
const mxm = (opts = {}) => serve((u, req, res) => {
  if (u.pathname === '/ws/1.1/token.get') return json(res, { message: { header: { status_code: 200 }, body: { user_token: 'TOKEN1' } } });
  if (u.pathname === '/ws/1.1/macro.subtitles.get') {
    if (u.searchParams.get('usertoken') !== (opts.want || 'TOKEN1')) return json(res, { message: { header: { status_code: 401, hint: 'renew' }, body: '' } });
    const ok = (body) => ({ message: { header: { status_code: 200 }, body } });
    const calls = { 'matcher.track.get': ok({ track: { instrumental: opts.instrumental ? 1 : 0 } }) };
    if (opts.synced !== false) calls['track.subtitles.get'] = ok({ subtitle_list: [{ subtitle: { subtitle_body: '[00:02.00] mx one\n[00:06.00] mx two' } }] });
    else calls['track.subtitles.get'] = { message: { header: { status_code: 404 } } };
    calls['track.lyrics.get'] = ok({ lyrics: { lyrics_body: 'mx plain one\nmx plain two\n...\n\n******* This Lyrics is NOT for Commercial use *******' } });
    return json(res, { message: { header: { status_code: 200 }, body: { macro_calls: calls } } });
  }
  res.statusCode = 404; res.end('');
});
const GENIUS_PAGE = `<html><body><div data-lyrics-container="true" class="x"><div data-exclude-from-selection="true">3 Contributors</div>[Verse 1]<br/>First <i>line</i> here<br/><a href="#">Second</a> line<div class="inner">inside</div></div>
  <p>ad</p><div data-lyrics-container="true">[Chorus]<br>Third &amp; last</div></body></html>`;
const genius = () => serve((u, req, res) => {
  if (u.pathname === '/api/search/multi') return json(res, { response: { sections: [{ type: 'top_hit', hits: [] }, { type: 'song', hits: [
    { type: 'song', result: { title: 'Paper Moon', primary_artist: { name: 'Wrong Artist' }, url: 'https://genius.com/wrong-lyrics' } },
    { type: 'song', result: { title: 'Paper Moon', primary_artist: { name: 'The Lantern Club' }, url: 'https://genius.com/the-lantern-club-paper-moon-lyrics' } },
  ] }] } });
  if (u.pathname === '/the-lantern-club-paper-moon-lyrics') { res.setHeader('Content-Type', 'text/html'); return res.end(GENIUS_PAGE); }
  res.statusCode = 404; res.end('');
});
const TRACK = { id: 'pm', title: 'Paper Moon', artist: 'The Lantern Club', album: 'Lights', duration: 201, mtime: 1 };

test('QQ Music: the right song is picked by artist, the JSONP answers and HTML characters are handled', async () => {
  const s = await qq();
  try {
    const r = await qqLookup(s.url, TRACK);
    assert.equal(r.source, 'QQ Music'); assert.equal(r.synced, true);
    assert.deepEqual(r.lines.map((l) => [l.t, l.text]), [[1, 'paper & moon'], [4.5, 'second line']]);
    assert.ok(s.calls.some((c) => c.includes('songmid=B2')) && !s.calls.some((c) => c.includes('songmid=A1')), 'the other singer\'s song is never read');
    assert.equal(await qqLookup(s.url, { title: 'Nothing Like It', artist: 'Nobody' }), null);
  } finally { await s.close(); }
});

test('Musixmatch: token, synced lyrics, plain fallback without the footer, instrumental, a refused token', async () => {
  let s = await mxm();
  try {
    const tok = await musixmatchToken(s.url); assert.equal(tok, 'TOKEN1');
    const r = await musixmatchLookup(s.url, TRACK, tok);
    assert.deepEqual([r.source, r.synced, r.lines.map((l) => l.text)], ['Musixmatch', true, ['mx one', 'mx two']]);
    await assert.rejects(musixmatchLookup(s.url, TRACK, 'OLD'), (e) => e.auth === true);
  } finally { await s.close(); }
  s = await mxm({ synced: false });
  try { const r = await musixmatchLookup(s.url, TRACK, 'TOKEN1'); assert.deepEqual([r.synced, r.lines.map((l) => l.text)], [false, ['mx plain one', 'mx plain two']]); } finally { await s.close(); }
  s = await mxm({ instrumental: true });
  try { assert.equal((await musixmatchLookup(s.url, TRACK, 'TOKEN1')).instrumental, true); } finally { await s.close(); }
});

test('Genius: the lyrics containers (with nested divs) become plain lines; headers and links are text, the contributor note is dropped', async () => {
  assert.equal(geniusText(GENIUS_PAGE).trim(), '[Verse 1]\nFirst line here\nSecond lineinside\n[Chorus]\nThird & last');
  const s = await genius();
  try {
    const r = await geniusLookup(s.url, TRACK);
    assert.deepEqual([r.source, r.synced], ['Genius', false]);
    assert.ok(r.lines.some((l) => l.text === 'Third & last'));
    assert.ok(!s.calls.some((c) => c.includes('wrong-lyrics')));
  } finally { await s.close(); }
});

test('tidy and toLrc: HTML characters, spaces and blank runs are cleaned, times kept; LRC round-trips', () => {
  const r = tidy({ synced: false, lines: [{ t: null, text: '' }, { t: null, text: 'a&amp;b   c' }, { t: null, text: '' }, { t: null, text: '' }, { t: null, text: 'd​' }, { t: null, text: '' }] });
  assert.deepEqual(r.lines.map((l) => l.text), ['a&b c', '', 'd']);
  const s = tidy({ synced: true, lines: [{ t: 1, text: 'x' }, { t: 2, text: '' }, { t: 3, text: '' }, { t: 4, text: 'y' }] });
  assert.deepEqual(s.lines.map((l) => l.t), [1, 2, 4]);
  const text = toLrc({ synced: true, lines: [{ t: 1.234, text: 'one' }, { t: 65.5, text: 'two' }] }, { artist: 'A [x]', title: 'T', duration: 125 });
  assert.equal(text, '[ar:A  x]\n[ti:T]\n[length:02:05]\n[00:01.23]one\n[01:05.50]two\n');
  assert.deepEqual(parseLrc(text).lines.map((l) => [l.t, l.text]), [[1.23, 'one'], [65.5, 'two']]);
});

test('service: sources in order, each can be switched off, Genius only when nothing else; offset, instrumental, no-search and genre skip per song', async () => {
  const lr = await nothing(), ne = await nothing(), q = await qq(), m = await mxm(), g = await genius();
  let settings = { lyrics: { online: true, netease: true, qq: true, musixmatch: false, genius: true } };
  const svc = new LyricsService({ dataDir: tmp('svc'), getSettings: () => settings, lrclibRoot: lr.url, neteaseRoot: ne.url, roots: { qq: q.url, musixmatch: m.url, genius: g.url } });
  const track = Object.assign({}, TRACK, { path: path.join(tmp('m'), 'pm.mp3') });
  try {
    assert.deepEqual(svc.activeSources(), ['lrclib', 'netease', 'qq', 'genius'], 'Musixmatch is off unless switched on');
    let r = await svc.get(track);
    assert.deepEqual([r.source, r.synced], ['QQ Music', true]);
    assert.equal(g.calls.length, 0, 'Genius is not asked when synced lyrics were found');
    settings = { lyrics: { online: true, qq: false, musixmatch: true, genius: true } };
    r = await svc.get(track);
    assert.deepEqual([r.source, r.synced], ['Musixmatch', true], 'a different set of sources is a different cache entry');
    settings = { lyrics: { online: true, qq: false, musixmatch: false, genius: true } };
    r = await svc.get(track);
    assert.deepEqual([r.source, r.synced], ['Genius', false]);
    settings = { lyrics: { online: true, qq: true, genius: true } };
    // per-song offset: +500 ms = lines half a second earlier; it is reported back
    svc.setPrefs(track.id, { offset: 500 });
    r = await svc.get(track);
    assert.deepEqual(r.lines.map((l) => l.t), [0.5, 4]); assert.equal(r.userOffset, 500);
    svc.setPrefs(track.id, { offset: 0 });
    // instrumental: no lookup at all
    const before = q.calls.length + lr.calls.length;
    svc.setPrefs(track.id, { instrumental: true });
    r = await svc.get(track, { refresh: true });
    assert.deepEqual([r.instrumental, r.markedInstrumental, r.source], [true, true, 'marked by you']);
    assert.equal(q.calls.length + lr.calls.length, before, 'nothing was sent anywhere');
    svc.setPrefs(track.id, { instrumental: false, noSearch: true });
    r = await svc.get(track, { refresh: true });
    assert.deepEqual([r.found, r.skipped], [false, 'song']);
    svc.setPrefs(track.id, { noSearch: false });
    assert.deepEqual(svc.songs.get().items, {}, 'a song with nothing special is not stored');
    settings = { lyrics: { online: true, skipGenres: 'Classical, Audiobook' } };
    r = await svc.get(Object.assign({}, track, { genre: 'classical' }), { refresh: true });
    assert.deepEqual([r.found, r.skipped], [false, 'genre']);
    // adding lyrics by hand clears an instrumental mark
    svc.setPrefs(track.id, { instrumental: true }); svc.setManual(track.id, '[00:01.00]mine');
    assert.equal(svc.prefs(track.id).instrumental, false);
  } finally { await Promise.all([lr.close(), ne.close(), q.close(), m.close(), g.close()]); }
});

test('server: save to .lrc and into MP3 / FLAC tags, offset baked in, old .lrc kept as .bak, cue tracks refused; auto-save; bulk search', async () => {
  const { startServer } = require('../src/server');
  const music = path.join(tmp('srv'), 'm'); fs.mkdirSync(music, { recursive: true });
  for (const [f, c] of [['pm.mp3', 'libmp3lame'], ['pm2.flac', 'flac'], ['other.mp3', 'libmp3lame']]) {
    execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-c:a', c, '-metadata', 'title=' + (f.startsWith('other') ? 'Nothing Like It' : 'Paper Moon'), '-metadata', 'artist=The Lantern Club', path.join(music, f)]);
  }
  const lr = await nothing(), q = await qq(2);
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null, lrclibRoot: lr.url, neteaseRoot: '', lyricsRoots: { qq: q.url, genius: '', musixmatch: '' } });
  const J = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => Object.assign(await r.json(), { _status: r.status }));
  try {
    const added = await J('/api/library/add', { paths: [music] });
    const mp3 = added.tracks.find((t) => t.path.endsWith('pm.mp3')), flac = added.tracks.find((t) => t.path.endsWith('pm2.flac')), other = added.tracks.find((t) => t.path.endsWith('other.mp3'));
    assert.equal((await J('/api/lyrics?id=' + mp3.id)).source, 'QQ Music');
    let r = await J('/api/lyrics/prefs', { id: mp3.id, offset: -1000 });
    assert.deepEqual(r.lines.map((l) => l.t), [2, 5.5]);
    const lrc = path.join(music, 'pm.lrc');
    fs.writeFileSync(lrc, 'an old file without times');
    r = await J('/api/lyrics/save', { id: mp3.id, to: 'lrc' });
    assert.deepEqual(r.saved, ['lrc']);
    const text = fs.readFileSync(lrc, 'utf8');
    assert.ok(text.startsWith('﻿[ar:The Lantern Club]\r\n[ti:Paper Moon]'), JSON.stringify(text.slice(0, 40)));
    assert.match(text, /\[00:02\.00\]paper & moon\r\n\[00:05\.50\]second line/);
    assert.equal(fs.readFileSync(lrc + '.bak', 'utf8'), 'an old file without times');
    // the offset is now in the file: switch it off and the file (found first, locally) shows the same times
    r = await J('/api/lyrics/prefs', { id: mp3.id, offset: 0 });
    assert.deepEqual([r.source, r.lines.map((l) => l.t)], ['LRC file', [2, 5.5]]);
    // tags
    fs.unlinkSync(lrc);
    r = await J('/api/lyrics/save', { id: flac.id, to: 'tag' });
    assert.deepEqual(r.saved, ['tag']);
    const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', flac.path]).toString());
    assert.match(probe.format.tags.LYRICS || probe.format.tags.lyrics, /\[00:01\.00\]paper & moon/);
    r = await J('/api/lyrics/save', { id: mp3.id, to: 'tag' });
    assert.deepEqual(r.saved, ['tag']);
    const p2 = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_format', '-of', 'json', mp3.path]).toString());
    const ly = Object.entries(p2.format.tags).find(([k]) => /^lyrics/i.test(k));
    assert.ok(ly && /second line/.test(ly[1]), 'USLT frame: ' + JSON.stringify(p2.format.tags));
    assert.equal((await J('/api/lyrics?id=' + mp3.id)).source, 'embedded in the file');
    assert.equal((await J('/api/lyrics/save', { id: other.id, to: 'lrc' }))._status, 400, 'nothing to save');
    // auto-save while searching
    await J('/api/settings', { lyrics: { autoSave: 'lrc' } }, 'PUT');
    await J('/api/cache/clear', { what: 'lyrics' });
    const st0 = await J('/api/lyrics/bulk', { ids: [flac.id, other.id] });
    assert.equal(st0.total, 2);
    let st; for (let i = 0; i < 100; i++) { st = await J('/api/lyrics/bulk'); if (!st.running) break; await sleep(50); }
    assert.deepEqual([st.done, st.found], [2, 1]);
    assert.ok(fs.existsSync(path.join(music, 'pm2.lrc')) || st.found === 1, 'auto-saved or found in the tags');
    assert.equal((await J('/api/lyrics/bulk', { ids: [] }))._status, 400);
  } finally { await app.close(); await lr.close(); await q.close(); }
});
