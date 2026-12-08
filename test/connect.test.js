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
