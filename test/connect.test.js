'use strict';
// 2.2 Connect: Discord Rich Presence (against a fake Discord IPC socket) and the phone remote (a real second server on 127.0.0.1).
const test = require('node:test'), assert = require('node:assert');
const net = require('net'), fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const { DiscordPresence, buildActivity, encode, decode, pipePaths, fill, OP } = require('../electron/discord');
const { hashPassword, checkPassword, lanAddresses } = require('../src/server/remote');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), 'conn-' + p + '-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return true; await sleep(20); } return false; };

test('discord frames: encode / decode round trip, split frames wait for the rest, a crazy length is refused', () => {
  const a = encode(OP.HANDSHAKE, { v: 1, client_id: '123' }), b = encode(OP.FRAME, { cmd: 'X' });
  const all = Buffer.concat([a, b]);
  const r1 = decode(all.subarray(0, a.length + 5));
  assert.deepEqual(r1.frames.map((f) => f.op), [0]); assert.equal(r1.rest.length, 5);
  const r2 = decode(Buffer.concat([r1.rest, all.subarray(a.length + 5)]));
  assert.deepEqual(r2.frames.map((f) => f.data), [{ cmd: 'X' }]);
  const bad = Buffer.alloc(8); bad.writeInt32LE(1, 0); bad.writeInt32LE(1 << 30, 4);
  assert.throws(() => decode(bad));
  assert.ok(pipePaths('win32')[0].startsWith('\\\\?\\pipe\\discord-ipc-0'));
  assert.equal(pipePaths('linux', { XDG_RUNTIME_DIR: '/run/user/5' })[0], '/run/user/5/discord-ipc-0');
});

test('discord activity: lines from templates, "Listening" type, progress / time left / no time, paused handling, cover', () => {
  const track = { title: 'Paper Moon', artist: 'The Lantern Club', album: 'Lights', year: 2021, duration: 200 };
  const now = 1_000_000;
  let a = buildActivity({ track, playing: true, position: 50, at: now }, {}, now);
  assert.deepEqual([a.type, a.details, a.state], [2, 'Paper Moon', 'by The Lantern Club']);
  assert.deepEqual(a.timestamps, { start: now - 50000, end: now + 150000 });
  a = buildActivity({ track, playing: true, position: 50, at: now }, { time: 'remaining' }, now);
  assert.deepEqual(a.timestamps, { end: now + 150000 });
  a = buildActivity({ track, playing: true, position: 50, at: now }, { time: 'off', details: '{artist} – {title}', state: '{album} ({year})', coverUrl: 'https://x/y.jpg' }, now);
  assert.equal(a.timestamps, undefined); assert.equal(a.details, 'The Lantern Club – Paper Moon'); assert.equal(a.state, 'Lights (2021)');
  assert.deepEqual(a.assets, { large_image: 'https://x/y.jpg', large_text: 'Lights' });
  assert.equal(buildActivity({ track, playing: false, position: 5 }, {}), null, 'paused: nothing unless asked');
  a = buildActivity({ track, playing: false, position: 5 }, { showPaused: true });
  assert.equal(a.timestamps, undefined); assert.equal(a.assets.small_text, 'Paused');
  assert.equal(buildActivity({ track: { title: 'X', duration: 0 }, playing: true, position: 0 }, { state: 'by {artist}' }).state, undefined, 'no artist: no empty "by"');
  assert.equal(fill('{title} · {album}', { title: 'A' }), 'A');
  assert.equal(buildActivity({ track: Object.assign({}, track, { title: 'x'.repeat(300) }), playing: true, position: 0 }, {}).details.length, 128);
});

test('discord client: handshake, READY, activity sent once per change, cleared, reconnects after Discord restarts, wrong id = off', async () => {
  const dir = tmp('dc'), sock = path.join(dir, 'discord-ipc-0');
  const got = [];
  let conns = [];
  const fake = () => net.createServer((c) => {
    conns.push(c); let buf = Buffer.alloc(0);
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]); const r = decode(buf); buf = r.rest;
      for (const f of r.frames) {
        got.push(f);
        if (f.op === OP.HANDSHAKE) c.write(encode(OP.FRAME, { cmd: 'DISPATCH', evt: 'READY', data: { user: { username: 'tester' } } }));
      }
    });
    c.on('error', () => {});
  });
  let srv = fake(); await new Promise((r) => srv.listen(sock, r));
  const p = new DiscordPresence({ paths: [path.join(dir, 'nothing-here'), sock], retryMs: 100, pid: 42 });
  try {
    p.configure({ enabled: true, clientId: 'abc' });
    assert.equal(p.enabled, false, 'an Application ID is a long number');
    p.configure({ enabled: true, clientId: '123456789012345678' });
    assert.ok(await until(() => p.status().connected));
    assert.equal(p.status().user, 'tester');
    assert.deepEqual(got[0].data, { v: 1, client_id: '123456789012345678' });
    const act = { type: 2, details: 'Song' };
    p.set(act); p.set(act); p.set(Object.assign({}, act));
    await sleep(80);
    const sets = () => got.filter((f) => f.data && f.data.cmd === 'SET_ACTIVITY');
    assert.equal(sets().length, 1, 'the same activity is sent once');
    assert.deepEqual(sets()[0].data.args, { pid: 42, activity: act });
    p.set(null); await sleep(60);
    assert.equal(sets()[1].data.args.activity, null);
    // Discord quits and comes back: Prism reconnects and sends what it shows now
    p.set({ type: 2, details: 'Other' });
    await sleep(60);
    for (const c of conns) c.destroy(); conns = [];
    await new Promise((r) => srv.close(r));
    assert.ok(await until(() => !p.status().connected));
    srv = fake(); await new Promise((r) => srv.listen(sock, r));
    assert.ok(await until(() => p.status().connected, 4000), 'reconnected');
    assert.ok(await until(() => sets().length >= 4 && sets()[sets().length - 1].data.args.activity.details === 'Other'));
    p.configure({ enabled: false, clientId: '123456789012345678' });
    assert.equal(p.status().connected, false);
  } finally { p.close(); for (const c of conns) c.destroy(); srv.close(); }
});

test('remote: passwords are stored as scrypt hashes and checked in constant time; LAN addresses skip internal / link-local', () => {
  const h = hashPassword('secret!'); assert.match(h, /^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
  assert.ok(checkPassword('secret!', h)); assert.ok(!checkPassword('secret', h)); assert.ok(!checkPassword('x', 'garbage')); assert.notEqual(hashPassword('secret!'), h, 'salted');
  const l = lanAddresses({ lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true }], eth: [{ address: '169.254.3.3', family: 'IPv4', internal: false }, { address: '192.168.1.20', family: 'IPv4', internal: false }, { address: 'fe80::1', family: 'IPv6', internal: false }], vpn: [{ address: '100.64.0.2', family: 'IPv4', internal: false }] });
  assert.deepEqual(l.map((a) => a.address), ['192.168.1.20', '100.64.0.2']);
});

test('remote server: off until a password is set; login (rate limited), state from the window, commands to the window, search, cover, watch-only, logout', async () => {
  const { startServer } = require('../src/server');
  const music = path.join(tmp('m'), 'm'); fs.mkdirSync(music, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-f', 'lavfi', '-i', 'color=c=red:s=64x64', '-map', '0:a', '-map', '1:v', '-frames:v', '1', '-c:v', 'mjpeg', '-disposition:v', 'attached_pic', '-metadata', 'title=Paper Moon', '-metadata', 'artist=The Lantern Club', '-metadata', 'album=Lights', path.join(music, 'a.mp3')]);
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null, remoteHost: '127.0.0.1' });
  const L = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => Object.assign(await r.json(), { _s: r.status }));
  let R = null;
  const call = (u, b, tok) => fetch(R + u, { method: b ? 'POST' : 'GET', headers: Object.assign({ 'Content-Type': 'application/json' }, tok ? { Authorization: 'Bearer ' + tok } : {}), body: b ? JSON.stringify(b) : undefined });
  try {
    const added = await L('/api/library/add', { paths: [music] });
    const t = added.tracks[0];
    let info = await L('/api/remote/info');
    assert.deepEqual([info.running, info.hasPassword], [false, false]);
    await L('/api/settings', { remote: { enabled: true, port: 0 } }, 'PUT');
    assert.equal((await L('/api/remote/info')).running, false, 'no password: not started');
    assert.equal((await L('/api/remote/password', { password: '123' }))._s, 400);
    info = await L('/api/remote/password', { password: 'lantern-light' });
    assert.equal(info.running, true);
    assert.ok(!JSON.stringify(await L('/api/settings')).includes('lantern-light'), 'the password itself is never stored');
    R = 'http://127.0.0.1:' + app.remote.port;
    // the page is served without a login; everything else needs one
    const page = await fetch(R + '/'); assert.equal(page.status, 200); assert.match(await page.text(), /Prism Remote/);
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.equal((await call('/r/state')).status, 401);
    assert.equal((await fetch(R + '/api/settings')).status, 401, 'the main API is not reachable through the remote port');
    assert.equal((await call('/r/login', { password: 'nope' })).status, 401);
    const ok = await (await call('/r/login', { password: 'lantern-light' })).json();
    assert.ok(ok.token && ok.token.length >= 30);
    // the window reports its state; the phone sees it, with the position moving on while playing
    await L('/api/remote/state', { track: { id: t.id, title: t.title, artist: t.artist, album: 'Lights', duration: 2 }, playing: true, position: 0.5, volume: 0.6, order: 'shuffle', playlist: 'Default', index: 0, queue: [{ id: t.id, title: t.title, artist: t.artist, duration: 2 }] }, 'PUT');
    await sleep(120);
    let st = await (await call('/r/state', null, ok.token)).json();
    assert.deepEqual([st.track.title, st.playing, st.volume, st.order, st.queue.length, st.windows], ['Paper Moon', true, 0.6, 'shuffle', 1, 0]);
    assert.ok(st.position > 0.55 && st.position <= 2, String(st.position));
    // commands: none while no window listens; then they reach the window's event stream
    assert.equal((await call('/r/cmd', { cmd: 'next' }, ok.token)).status, 409);
    const ctrl = new AbortController();
    const ev = await fetch(app.url + '/api/remote/events', { signal: ctrl.signal });
    const reader = ev.body.getReader(); let text = '';
    const readUntil = async (re) => { const end = Date.now() + 3000; while (!re.test(text) && Date.now() < end) { const { value } = await reader.read(); text += Buffer.from(value).toString(); } return re.test(text); };
    await readUntil(/hello/);
    assert.equal((await call('/r/cmd', { cmd: 'seek', position: 1.25 }, ok.token)).status, 200);
    assert.equal((await call('/r/cmd', { cmd: 'volume', volume: 7 }, ok.token)).status, 200);
    assert.equal((await call('/r/cmd', { cmd: 'playTracks', ids: [t.id, 'nope'] }, ok.token)).status, 200);
    assert.equal((await call('/r/cmd', { cmd: 'rm -rf' }, ok.token)).status, 400);
    assert.equal((await call('/r/cmd', { cmd: 'enqueue', ids: ['nope'] }, ok.token)).status, 400);
    assert.ok(await readUntil(/playTracks/));
    const cmds = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    assert.deepEqual(cmds, [{ cmd: 'seek', position: 1.25 }, { cmd: 'volume', volume: 1 }, { cmd: 'playTracks', ids: [t.id] }]);
    // the page's colours: the window's colour engine + font are public files, the window's colour settings come with the state, palettes need a login
    const cj = await fetch(R + '/js/color.js'); assert.equal(cj.status, 200); assert.match(cj.headers.get('content-type'), /javascript/); assert.match(await cj.text(), /export function buildTheme/);
    assert.equal((await fetch(R + '/fonts/montserrat-latin.woff2')).status, 200);
    assert.equal((await fetch(R + '/js/state.js')).status, 401, 'nothing else of the window is served');
    assert.deepEqual(st.appearance && [st.appearance.colors, st.appearance.look], ['standard', 'flat']);
    assert.equal((await call(`/r/palette?id=${t.id}`)).status, 401);
    assert.deepEqual(await (await call(`/r/palette?id=${t.id}`, null, ok.token)).json(), { palette: null }, 'not measured by the window yet');
    const bd = await fetch(`${R}/r/backdrop?id=${t.id}&mode=window&amount=1&sat=1.5&b=0.55&t=${ok.token}`);
    assert.equal(bd.status, 200); assert.match(bd.headers.get('content-type'), /image/);
    // search + cover (token in the address for <img>)
    const s = await (await call('/r/search?q=lantern%20paper', null, ok.token)).json();
    assert.deepEqual(s.tracks.map((x) => x.id), [t.id]);
    const cov = await fetch(`${R}/r/cover?id=${t.id}&size=200&t=${ok.token}`);
    assert.equal(cov.status, 200); const cb = Buffer.from(await cov.arrayBuffer()); assert.deepEqual([cb[0], cb[1]], [0xff, 0xd8]);
    // watch only
    await L('/api/settings', { remote: { control: false } }, 'PUT');
    assert.equal((await call('/r/cmd', { cmd: 'next' }, ok.token)).status, 403);
    // rate limit: 6 wrong passwords a minute from one address
    for (let i = 0; i < 6; i++) await call('/r/login', { password: 'wrong' + i });
    assert.equal((await call('/r/login', { password: 'lantern-light' })).status, 429);
    // a new password logs every phone out; "logout" forgets this phone
    await L('/api/remote/password', { password: 'another-one' });
    R = 'http://127.0.0.1:' + app.remote.port;
    assert.equal((await call('/r/state', null, ok.token)).status, 401);
    // switched off: the port closes
    const port = app.remote.port;
    await L('/api/settings', { remote: { enabled: false } }, 'PUT');
    await sleep(100);
    await assert.rejects(fetch('http://127.0.0.1:' + port + '/'));
    ctrl.abort();
  } finally { await app.close(); }
});

test('phone stream: which files the phone gets as they are (else a lossless WAV); the lyric settings travel with the colours', () => {
  const { phoneCodec, lookOf } = require('../src/server/remote');
  const can = new Set(['mp3', 'aac', 'flac', 'wav']);
  assert.equal(phoneCodec({ path: 'a.mp3', codecName: 'mp3', channels: 2 }, can), 'mp3');
  assert.equal(phoneCodec({ path: 'a.flac', codecName: 'flac', channels: 2 }, can), 'flac');
  assert.equal(phoneCodec({ path: 'a.m4a', codecName: 'alac', channels: 2 }, can), '', 'ALAC only where the phone says it plays it');
  assert.equal(phoneCodec({ path: 'a.m4a', codecName: 'alac', channels: 2 }, new Set(['alac'])), 'alac');
  assert.equal(phoneCodec({ path: 'a.flac', codecName: 'flac', channels: 6 }, can), '', 'surround: converted to stereo');
  assert.equal(phoneCodec({ path: 'a.flac', codecName: 'flac', channels: 2, cue: true }, can), '', 'a song from a cue sheet is a part of the file');
  assert.equal(phoneCodec({ path: 'a.wv', codecName: 'wavpack', channels: 2 }, can), '');
  assert.equal(phoneCodec({ path: 'a.dsf', codecName: 'dsd_lsbf_planar', channels: 2 }, can), '');
  assert.equal(phoneCodec({ path: 'a.wav', codecName: 'pcm_f32le', channels: 2 }, can), '', 'float WAV: not every phone');
  assert.deepEqual([lookOf({ lyrics: { past: 'bright', fade: false } }).lyPast, lookOf({ lyrics: { past: 'bright', fade: false } }).lyFade], ['bright', false]);
  assert.deepEqual([lookOf({}).lyPast, lookOf({}).lyFade], ['dim', true]);
  assert.deepEqual([lookOf({}).outlines, lookOf({ appearance: { outlines: false } }).outlines], [true, false], 'panel outlines travel to the phone');
  const ff = require('../src/server/ffmpeg');
  assert.equal(ff.transcodePlan({ codecName: 'flac', sampleRate: 192000, channels: 2, bits: 24, duration: 1 }, { maxRate: 96000 }).rate, 96000);
  assert.equal(ff.transcodePlan({ codecName: 'flac', sampleRate: 176400, channels: 2, bits: 24, duration: 1 }, { maxRate: 96000 }).rate, 88200);
  assert.equal(ff.transcodePlan({ codecName: 'dsd_lsbf_planar', sampleRate: 2822400, channels: 2, duration: 1 }, { maxRate: 96000 }).rate, 88200);
  assert.equal(ff.transcodePlan({ codecName: 'flac', sampleRate: 192000, channels: 2, bits: 24, duration: 1 }).rate, 192000, 'the window keeps 192 kHz');
});

test('phone: lyrics, stream mode (the file itself or a WAV, both seekable), plays counted, handoff back to the PC, stream switch', async () => {
  const { startServer } = require('../src/server');
  const music = path.join(tmp('m'), 'm'); fs.mkdirSync(music, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-metadata', 'title=Paper Moon', '-metadata', 'artist=The Lantern Club', path.join(music, 'a.mp3')]);
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=3:sample_rate=48000', '-c:a', 'flac', '-metadata', 'title=River Glass', '-metadata', 'artist=The Lantern Club', path.join(music, 'b.flac')]);
  fs.writeFileSync(path.join(music, 'a.lrc'), '[00:00.50]First light\n[00:01.80]Second line\n');
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null, remoteHost: '127.0.0.1' });
  const L = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => Object.assign(await r.json(), { _s: r.status }));
  try {
    const added = await L('/api/library/add', { paths: [music] });
    const a = added.tracks.find((x) => x.title === 'Paper Moon'), b = added.tracks.find((x) => x.title === 'River Glass');
    await L('/api/settings', { remote: { enabled: true, port: 0 }, lyrics: { online: false } }, 'PUT');
    await L('/api/remote/password', { password: 'lantern-light' });
    const R = 'http://127.0.0.1:' + app.remote.port;
    const { token } = await (await fetch(R + '/r/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'lantern-light' }) })).json();
    const H = { Authorization: 'Bearer ' + token };
    const get = (u, h = {}) => fetch(R + u, { headers: Object.assign({}, H, h) });
    const post = (u, body) => fetch(R + u, { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H), body: JSON.stringify(body) });
    // lyrics: the same answer as the window's (here: the .lrc beside the song), the timing helpers are public like color.js
    assert.equal((await fetch(R + `/r/lyrics?id=${a.id}`)).status, 401);
    const ly = await (await get(`/r/lyrics?id=${a.id}`)).json();
    assert.deepEqual([ly.found, ly.synced, ly.lines.filter((l) => l.text).map((l) => l.text)], [true, true, ['First light', 'Second line']]);
    assert.ok(Math.abs(ly.lines.find((l) => l.text === 'First light').t - 0.5) < 0.01);
    assert.equal((await get(`/r/lyrics?id=${b.id}`).then((r) => r.json())).found, false);
    const ll = await fetch(R + '/js/lyriclogic.js'); assert.equal(ll.status, 200); assert.match(await ll.text(), /export function indexAt/);
    // the window's state: a window of the playlist, with each song's rev for the colours
    await L('/api/remote/state', { track: { id: b.id, title: 'River Glass', duration: 3 }, playing: true, position: 1, index: 151, queueStart: 150, playlist: 'Big', queue: [{ id: a.id, title: 'Paper Moon' }, { id: b.id, title: 'River Glass' }] }, 'PUT');
    const st = await (await get('/r/state')).json();
    assert.deepEqual([st.queueStart, st.index, st.queue.length, st.stream], [150, 151, 2, true]);
    assert.ok(st.queue[1].rev && st.queue[1].rev !== '0', 'rev for the cover colours');
    // stream: an mp3 the phone plays as it is (Range works: seeking)
    let r = await get(`/r/audio?id=${a.id}&can=mp3,flac`);
    assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'audio/mpeg');
    assert.equal(Number(r.headers.get('content-length')), fs.statSync(path.join(music, 'a.mp3')).size); await r.arrayBuffer();
    r = await get(`/r/audio?id=${a.id}&can=mp3`, { Range: 'bytes=100-199' });
    assert.equal(r.status, 206); assert.equal((await r.arrayBuffer()).byteLength, 100);
    // a FLAC the phone says it cannot play (or orig=0 after the phone failed): a WAV of the exact length, seekable
    r = await get(`/r/audio?id=${b.id}&can=mp3&t=${token}`, { Authorization: '' });
    assert.equal(r.status, 200, 'the token in the address works (<audio> sends no headers)'); assert.equal(r.headers.get('content-type'), 'audio/wav');
    const wav = Buffer.from(await r.arrayBuffer());
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF'); assert.equal(wav.readUInt32LE(24), 48000);
    assert.equal(wav.length, Number(r.headers.get('content-length')));
    r = await get(`/r/audio?id=${b.id}&can=flac`); assert.equal(r.headers.get('content-type'), 'audio/flac'); await r.arrayBuffer();
    r = await get(`/r/audio?id=${b.id}&can=flac&orig=0`); assert.equal(r.headers.get('content-type'), 'audio/wav'); await r.arrayBuffer();
    r = await get(`/r/audio?id=${b.id}&can=flac&mid=1`); assert.equal(r.headers.get('content-type'), 'audio/wav', 'a FLAC started mid-song comes as the WAV (one request to get there)'); await r.arrayBuffer();
    r = await get(`/r/audio?id=${a.id}&can=mp3&mid=1`); assert.equal(r.headers.get('content-type'), 'audio/mpeg', 'an mp3 seeks quickly as it is'); await r.arrayBuffer();
    r = await get(`/r/audio?id=${b.id}&can=mp3`, { Range: 'bytes=44-1043' });
    assert.equal(r.status, 206); assert.equal((await r.arrayBuffer()).byteLength, 1000);
    // what the phone plays counts like a play on the PC
    assert.equal((await post('/r/nowplaying', { id: a.id })).status, 200);
    const pl = await (await post('/r/played', { id: a.id, started: Math.floor(Date.now() / 1000) - 5 })).json();
    assert.equal(pl.ok, true); assert.equal(pl.stats.plays, 1);
    const hist = await L('/api/stats/history');
    assert.equal(hist.plays.filter((p) => p[0] === a.id || p.id === a.id).length, 1);
    assert.equal((await post('/r/played', { id: 'nope' })).status, 404);
    // handoff: the phone gives the music back (only known songs; the index stays inside the list)
    const ctrl = new AbortController();
    const ev = await fetch(app.url + '/api/remote/events', { signal: ctrl.signal });
    const reader = ev.body.getReader(); let text = '';
    const readUntil = async (re) => { const end = Date.now() + 3000; while (!re.test(text) && Date.now() < end) { const { value } = await reader.read(); text += Buffer.from(value).toString(); } return re.test(text); };
    await readUntil(/hello/);
    assert.equal((await post('/r/cmd', { cmd: 'handoff', ids: ['x'] })).status, 400);
    assert.equal((await post('/r/cmd', { cmd: 'handoff', ids: [a.id, 'x', b.id], index: 9, position: 1.5, play: true, plIndex: 151 })).status, 200);
    assert.ok(await readUntil(/handoff/));
    const c = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6))).find((x) => x.cmd === 'handoff');
    assert.deepEqual(c, { cmd: 'handoff', ids: [a.id, b.id], index: 1, position: 1.5, play: true, plIndex: 151 });
    ctrl.abort();
    // streaming switched off in Prism: no audio, no plays, the state says so
    await L('/api/settings', { remote: { stream: false } }, 'PUT');
    assert.equal((await get(`/r/audio?id=${a.id}&can=mp3`)).status, 403);
    assert.equal((await post('/r/played', { id: a.id })).status, 403);
    assert.equal((await (await get('/r/state')).json()).stream, false);
  } finally { await app.close(); }
});

test('stream mode both ways: the phone reports what it plays to the window, the window steers that phone only; visualiser frames reach the phones', async () => {
  const { startServer } = require('../src/server');
  const music = path.join(tmp('m'), 'm'); fs.mkdirSync(music, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-metadata', 'title=Paper Moon', path.join(music, 'a.mp3')]);
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null, remoteHost: '127.0.0.1' });
  const L = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => Object.assign(await r.json().catch(() => ({})), { _s: r.status }));
  const ctrl = new AbortController();
  try {
    const a = (await L('/api/library/add', { paths: [music] })).tracks[0];
    await L('/api/settings', { remote: { enabled: true, port: 0 } }, 'PUT');
    await L('/api/remote/password', { password: 'lantern-light' });
    const R = 'http://127.0.0.1:' + app.remote.port;
    const login = async () => (await (await fetch(R + '/r/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'lantern-light' }) })).json()).token;
    const tokA = await login(), tokB = await login();
    const post = (tok, u, b) => fetch(R + u, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: JSON.stringify(b) });
    const state = async (tok) => (await fetch(R + '/r/state', { headers: { Authorization: 'Bearer ' + tok } })).json();
    const js = await fetch(R + '/js/vizlib.js'); assert.equal(js.status, 200); assert.match(await js.text(), /export const VIZ/);
    assert.equal((await fetch(R + '/js/milkdrop.js')).status, 200, 'vizlib imports it (it loads nothing by itself)');
    // the window listens
    const ev = await fetch(app.url + '/api/remote/events', { signal: ctrl.signal });
    const reader = ev.body.getReader(); let text = '';
    const msgs = () => text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => JSON.parse(l.slice(6)));
    const readUntil = async (fn) => { const end = Date.now() + 3000; while (!fn() && Date.now() < end) { const { value } = await reader.read(); text += Buffer.from(value).toString(); } return fn(); };
    await readUntil(() => /hello/.test(text));
    // nothing to steer yet
    assert.equal((await L('/api/remote/tophone', { cmd: 'pause' }))._s, 409);
    // phone A streams: the window hears it (and shows it)
    assert.equal((await post(tokA, '/r/phone', { active: true, id: a.id, position: 1.2, playing: true, duration: 3, pc: 4 })).status, 200);
    assert.ok(await readUntil(() => msgs().some((m) => m.cmd === 'phone' && m.state)));
    const ph = msgs().find((m) => m.cmd === 'phone').state;
    assert.deepEqual([ph.id, ph.playing, ph.pc, ph.duration], [a.id, true, 4, 3]); assert.ok(ph.position >= 1.2);
    // the window steers it: only phone A gets the commands (once), phone B in Remote mode does not
    assert.equal((await L('/api/remote/tophone', { cmd: 'seek', position: 2 }))._s, 200);
    assert.equal((await L('/api/remote/tophone', { cmd: 'playId', id: a.id }))._s, 200);
    assert.equal((await L('/api/remote/tophone', { cmd: 'playId', id: 'nope' }))._s, 409);
    assert.equal((await L('/api/remote/tophone', { cmd: 'rm -rf' }))._s, 409);
    assert.deepEqual((await state(tokB)).phoneCmds, []);
    assert.deepEqual((await state(tokA)).phoneCmds, [{ cmd: 'seek', position: 2 }, { cmd: 'playId', position: 0, id: a.id }]);
    assert.deepEqual((await state(tokA)).phoneCmds, [], 'delivered once');
    // phone B takes over; then it stops streaming: the window is told
    await post(tokB, '/r/phone', { active: true, id: a.id, position: 0, playing: false });
    await L('/api/remote/tophone', { cmd: 'play' });
    assert.deepEqual((await state(tokA)).phoneCmds, []); assert.deepEqual((await state(tokB)).phoneCmds, [{ cmd: 'play' }]);
    text = '';
    await post(tokB, '/r/phone', { active: false });
    assert.ok(await readUntil(() => msgs().some((m) => m.cmd === 'phone' && m.state === null)));
    assert.equal((await L('/api/remote/tophone', { cmd: 'pause' }))._s, 409);
    // visualiser: a phone opens it -> the window is asked for frames -> they reach the phone; closed -> the window stops
    text = '';
    const vc = new AbortController();
    const vz = await fetch(`${R}/r/viz?t=${tokA}`, { signal: vc.signal });
    assert.equal(vz.headers.get('content-type'), 'text/event-stream');
    assert.ok(await readUntil(() => msgs().some((m) => m.cmd === 'viz' && m.on === true)));
    const frame = Buffer.alloc(1541, 7); frame.writeUInt32LE(48000, 0);
    assert.equal((await fetch(app.url + '/api/remote/viz', { method: 'PUT', body: frame })).status, 204);
    const vr = vz.body.getReader(); let vt = '';
    const end = Date.now() + 3000; while (!/data: /.test(vt) && Date.now() < end) { const { value } = await vr.read(); vt += Buffer.from(value).toString(); }
    const got = Buffer.from(/data: (\S+)/.exec(vt)[1], 'base64');
    assert.equal(got.length, 1541); assert.equal(got.readUInt32LE(0), 48000);
    assert.equal((await fetch(`${R}/r/viz`)).status, 401, 'needs the login');
    vc.abort();
    assert.ok(await readUntil(() => msgs().some((m) => m.cmd === 'viz' && m.on === false)));
  } finally { ctrl.abort(); await app.close(); }
});

test('slow Wi-Fi: a seekable constant-bitrate MP3 at 320 / 192 / 128, the speed check, the playlist only when it changed, what each song costs', async () => {
  const { startServer } = require('../src/server');
  const { streamInfo } = require('../src/server/remote');
  assert.deepEqual(streamInfo({ path: 'a.flac', codecName: 'flac', channels: 2, bitrate: 900, sampleRate: 44100, bits: 16, duration: 10 }), { k: 'flac', kbps: 900, wk: 1411 });
  assert.deepEqual(streamInfo({ path: 'a.wv', codecName: 'wavpack', channels: 2, bitrate: 2000, sampleRate: 192000, bits: 24, duration: 10 }), { k: '', kbps: 2000, wk: 4608 }, 'a WAV of at most 96 kHz');
  const music = path.join(tmp('m'), 'm'); fs.mkdirSync(music, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=6:sample_rate=96000', '-c:a', 'flac', '-metadata', 'title=River Glass', path.join(music, 'b.flac')]);
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null, remoteHost: '127.0.0.1' });
  const L = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then(async (r) => Object.assign(await r.json().catch(() => ({})), { _s: r.status }));
  try {
    const t = (await L('/api/library/add', { paths: [music] })).tracks[0];
    await L('/api/settings', { remote: { enabled: true, port: 0 } }, 'PUT');
    await L('/api/remote/password', { password: 'lantern-light' });
    const R = 'http://127.0.0.1:' + app.remote.port;
    const { token } = await (await fetch(R + '/r/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'lantern-light' }) })).json();
    const get = (u, h = {}) => fetch(R + u, { headers: Object.assign({ Authorization: 'Bearer ' + token }, h) });
    await sleep(800);
    // the playlist comes only when it changed (qv), the songs say what they cost, the MP3 encoder is there
    await L('/api/remote/state', { track: { id: t.id, title: 'River Glass', duration: 6 }, playing: false, position: 0, index: 0, playlist: 'P', queue: [{ id: t.id, title: 'River Glass' }] }, 'PUT');
    const s1 = await (await get('/r/state')).json();
    assert.equal(s1.lossy, true); assert.ok(s1.qv); assert.equal(s1.queue.length, 1);
    assert.deepEqual([s1.queue[0].k, s1.queue[0].wk > 0, s1.track.k], ['flac', true, 'flac']);
    assert.equal((await (await get('/r/state?qv=' + s1.qv)).json()).queue, null, 'unchanged: not sent again');
    await L('/api/remote/state', { track: { id: t.id, title: 'River Glass', duration: 6 }, playing: false, position: 0, index: 0, playlist: 'P', queue: [{ id: t.id, title: 'River Glass' }, { id: t.id, title: 'River Glass' }] }, 'PUT');
    assert.equal((await (await get('/r/state?qv=' + s1.qv)).json()).queue.length, 2, 'changed: sent');
    // the MP3: exactly duration x kbps x 125 bytes, an MP3, seekable by byte
    let r = await get(`/r/audio?id=${t.id}&q=192`);
    const mp3 = Buffer.from(await r.arrayBuffer());
    assert.equal(r.headers.get('content-type'), 'audio/mpeg'); assert.equal(mp3.length, Math.ceil(t.duration * 192 * 125));
    const f = path.join(tmp('o'), 'x.mp3'); fs.writeFileSync(f, mp3);
    const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,bit_rate', '-of', 'csv=p=0', f]).toString().trim();
    assert.match(probe, /^mp3,192000/);
    r = await get(`/r/audio?id=${t.id}&q=128`, { Range: 'bytes=48000-63999' });
    assert.equal(r.status, 206); assert.equal(r.headers.get('content-range'), `bytes 48000-63999/${Math.ceil(t.duration * 16000)}`); assert.equal((await r.arrayBuffer()).byteLength, 16000);
    r = await get(`/r/audio?id=${t.id}&q=999&can=flac`); assert.equal(r.headers.get('content-type'), 'audio/flac', 'an unknown level: the file itself'); await r.arrayBuffer();
    // the speed check: incompressible bytes, as many as asked (at most 1 MB), not cached
    r = await get('/r/probe?n=100000'); const pb = Buffer.from(await r.arrayBuffer());
    assert.equal(pb.length, 100000); assert.equal(r.headers.get('cache-control'), 'no-store');
    assert.ok(require('zlib').gzipSync(pb).length > 99000, 'incompressible');
    assert.equal((await fetch(R + '/r/probe')).status, 401);
    // a small blurred backdrop for the phone
    const big = await fetch(`${R}/r/backdrop?id=${t.id}&mode=window&t=${token}`), small = await fetch(`${R}/r/backdrop?id=${t.id}&mode=window&small=1&t=${token}`);
    assert.equal(big.status, small.status);
  } finally { await app.close(); }
});

test('the phone lyrics widget: lyrics for any song by title / artist / length (the library song with its .lrc when it is there)', async () => {
  const { startServer } = require('../src/server');
  const music = path.join(tmp('m'), 'm'); fs.mkdirSync(music, { recursive: true });
  execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=5', '-metadata', 'title=Paper Moon', '-metadata', 'artist=The Lantern Club', path.join(music, 'a.mp3')]);
  fs.writeFileSync(path.join(music, 'a.lrc'), '[00:00.50]First light\n[00:02.00]Second line\n');
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null, remoteHost: '127.0.0.1' });
  const L = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then((r) => r.json());
  try {
    await L('/api/library/add', { paths: [music] });
    await L('/api/settings', { remote: { enabled: true, port: 0 }, lyrics: { online: false } }, 'PUT');
    await L('/api/remote/password', { password: 'lantern-light' });
    const R = 'http://127.0.0.1:' + app.remote.port;
    const { token } = await (await fetch(R + '/r/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'lantern-light' }) })).json();
    const get = (q) => fetch(`${R}/r/lyricsfor?${q}&t=${token}`).then(async (r) => Object.assign(await r.json(), { _s: r.status }));
    // as Spotify / Samsung Music name it: other case, a "Remastered" suffix, a featured artist, the length a second off
    const a = await get('title=paper%20moon%20-%20Remastered%202011&artist=The%20Lantern%20Club%2C%20Someone&duration=6');
    assert.deepEqual([a.found, a.synced, a.source], [true, true, 'LRC file']);
    assert.deepEqual(a.lines.filter((l) => l.text).map((l) => l.text), ['First light', 'Second line']);
    // not in the library, online lookup off here: nothing (the phone then shows "...")
    const b = await get('title=Not%20A%20Song&artist=Nobody&duration=200');
    assert.equal(b.found, false);
    assert.equal((await get('artist=Nobody'))._s, 400);
    assert.equal((await fetch(`${R}/r/lyricsfor?title=x`)).status, 401);
  } finally { await app.close(); }
});
