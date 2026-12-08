'use strict';
// 2.2 (server side): ratings read from the files, the local play log (+ CSV export, + "Last.fm + this PC"), the live bit rate.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const ff = require('../src/server/ffmpeg');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), 'f22-' + p + '-'));
const DIR = tmp('m');
const mk = (name, extra) => { const f = path.join(DIR, name); execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=500:duration=6', ...extra, f]); return f; };

test('ratings: Vorbis RATING (stars or 0-100), FMPS_RATING, ID3 POPM (the Windows steps); none = 0', async () => {
  const flac = mk('r.flac', ['-metadata', 'RATING=80', '-metadata', 'title=R']);
  assert.equal((await ff.probeTrack(flac)).rating, 4);
  const ogg = mk('r.ogg', ['-c:a', 'libvorbis', '-metadata', 'FMPS_RATING=0.4']);
  assert.equal((await ff.probeTrack(ogg)).rating, 2);
  const mp3 = mk('r.mp3', ['-id3v2_version', '3', '-metadata', 'title=x']);
  assert.equal((await ff.probeTrack(mp3)).rating, 0);
  // add a POPM frame (rating byte 255 = 5 stars) to the ID3v2.3 tag
  const b = fs.readFileSync(mp3), size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  const popm = Buffer.concat([Buffer.from('Windows Media Player 9 Series\0', 'latin1'), Buffer.from([255, 0, 0, 0, 0])]);
  const fr = Buffer.concat([Buffer.from('POPM'), Buffer.from([0, 0, 0, popm.length, 0, 0]), popm]);
  const body = Buffer.concat([fr, b.subarray(10, 10 + size)]), n = body.length;
  fs.writeFileSync(mp3, Buffer.concat([b.subarray(0, 6), Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]), body, b.subarray(10 + size)]));
  assert.equal((await ff.probeTrack(mp3)).rating, 5);
  assert.deepEqual([ff.ratingOf({ rating: '3' }), ff.ratingOf({ rating: '100' }), ff.ratingOf({ rate: '60' }), ff.ratingOf({ rating: '128' }), ff.ratingOf({ rating: 'x' })], [3, 5, 3, 3, 0]);
});

test('play log: every play with its time, CSV export, "Last.fm + this PC" counts only plays newer than the newest scrobble; live bit rate', async () => {
  const { startServer } = require('../src/server');
  const vbr = mk('v.mp3', ['-c:a', 'libmp3lame', '-q:a', '2', '-metadata', 'title=Varies', '-metadata', 'artist=Someone']);
  const app = await startServer({ dataDir: tmp('data'), port: 0, autoScan: false, audioHelper: null });
  const J = (u, b, m = b ? 'POST' : 'GET') => fetch(app.url + u, { method: m, headers: { 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }).then((r) => r.json());
  try {
    const added = await J('/api/library/add', { paths: [vbr] });
    const t = added.tracks[0];
    for (const at of [Date.UTC(2024, 0, 1), Date.UTC(2024, 5, 1), Date.UTC(2025, 0, 1)]) await J('/api/stats/played', { id: t.id, at });
    const h = await J('/api/stats/history');
    assert.deepEqual(h.plays.map((p) => [p[0], p[1], p[2], p[3]]), [[t.id, Date.UTC(2024, 0, 1), 'Someone', 'Varies'], [t.id, Date.UTC(2024, 5, 1), 'Someone', 'Varies'], [t.id, Date.UTC(2025, 0, 1), 'Someone', 'Varies']]);
    assert.equal((await J(`/api/stats/history?from=${Date.UTC(2024, 3, 1)}`)).plays.length, 2);
    const raw = Buffer.from(await (await fetch(app.url + '/api/stats/history?format=csv')).arrayBuffer());
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'UTF-8 with BOM (Excel reads it right)');
    assert.match(raw.toString('utf8', 3), /^played_at,artist,title,album,track_id\r\n2024-01-01T00:00:00\.000Z,"Someone","Varies",/);
    assert.deepEqual(app.library.playsAfter(Date.UTC(2024, 3, 1)), { [t.id]: 2 });
    // the live bit rate is measured from the packets around the position
    const a = await J(`/api/live/bitrate?id=${t.id}&t=0`), b = await J(`/api/live/bitrate?id=${t.id}&t=4`);
    assert.ok(a.kbps >= 8 && a.kbps < 400 && b.kbps >= 8, JSON.stringify([a, b]));
    const wav = mk('p.wav', []); const w = (await J('/api/library/add', { paths: [wav] })).tracks[0];
    assert.equal((await J(`/api/live/bitrate?id=${w.id}&t=1`)).kbps, null, 'PCM: nothing to measure');
  } finally { await app.close(); }
});
