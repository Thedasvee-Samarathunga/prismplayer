'use strict';
// 2.2 SACD images: a synthetic image (stereo area with 2 tracks, a 5-channel area with 1 track, track text) built here by the Scarlet Book layout,
// read by sacd.js, put into the library, streamed as DSDIFF (bit for bit), decoded by ffmpeg through the normal decoder, seeking inside a track.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const sacd = require('../src/server/sacd');
const { Library } = require('../src/server/library');
const { feed } = require('../src/server/feeder');
const ff = require('../src/server/ffmpeg');
const { dsdInfo, DopDecoder } = require('../src/server/dsd');

const SECTOR = 2048, FPS = 75, RATE = 2822400, BPF = RATE / 8 / FPS;      // 4704 bytes per channel per frame
const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), 'sacd-' + p + '-'));

// a real 1-bit stream: 2nd-order sigma-delta of a sine (so ffmpeg's decoder hears a tone)
function sigmaDelta(freq, frames, amp = 0.4) {
  const n = frames * BPF * 8, out = Buffer.alloc(frames * BPF);
  let i1 = 0, i2 = 0, y = 1;
  for (let k = 0; k < n; k++) {
    const x = amp * Math.sin((2 * Math.PI * freq * k) / RATE);
    i1 += x - y; i2 += i1 - y; y = i2 >= 0 ? 1 : -1;
    if (y > 0) out[k >> 3] |= 0x80 >> (k & 7);                               // most significant bit first
  }
  return out;
}
/** the audio sectors of an area: channel streams -> interleaved frames -> packets in sectors (frame starts carry their time code) */
function audioSectors(chans, firstFrame) {
  const frames = chans[0].length / BPF, nc = chans.length, fsz = BPF * nc;
  const stream = Buffer.alloc(frames * fsz);
  for (let f = 0; f < frames; f++) for (let i = 0; i < BPF; i++) for (let c = 0; c < nc; c++) stream[f * fsz + i * nc + c] = chans[c][f * BPF + i];
  const sectors = []; let pos = 0;
  while (pos < stream.length) {
    // at most one frame starts in a sector (frames are bigger than a sector)
    const startsHere = pos % fsz === 0 ? 0 : fsz - (pos % fsz);              // offset of the next frame start from pos
    let np = 1, nf = pos % fsz === 0 ? 1 : 0;
    let cap = SECTOR - 1 - 2 * np - 3 * nf;
    if (nf === 0 && startsHere < cap && pos + startsHere < stream.length) { np = 2; nf = 1; cap = SECTOR - 1 - 2 * np - 3 * nf; }
    const take = Math.min(cap, stream.length - pos);
    const s = Buffer.alloc(SECTOR);
    const pkts = [];
    if (np === 2 && startsHere < take) { pkts.push({ start: false, len: startsHere }); pkts.push({ start: true, len: take - startsHere }); }
    else { pkts.length = 0; np = 1; nf = pos % fsz === 0 ? 1 : 0; pkts.push({ start: nf === 1, len: Math.min(SECTOR - 1 - 2 - 3 * nf, stream.length - pos) }); }
    const pad = SECTOR - 1 - 2 * (pkts.length + 1) - 3 * nf - pkts.reduce((a, p) => a + p.len, 0);
    if (pad > 0) pkts.push({ start: false, len: pad, type: 7 });
    s[0] = (pkts.length << 5) | (nf << 2);
    let o = 1;
    for (const p of pkts) { s.writeUInt16BE((p.start ? 0x8000 : 0) | ((p.type || 2) << 11) | p.len, o); o += 2; }
    if (nf) { const startFrame = firstFrame + Math.ceil(pos / fsz) + (pos % fsz === 0 ? 0 : 0); const fi = pos % fsz === 0 ? pos / fsz : Math.floor(pos / fsz) + 1; const t = firstFrame + fi; void startFrame; s[o] = Math.floor(t / FPS / 60); s[o + 1] = Math.floor(t / FPS) % 60; s[o + 2] = t % FPS; o += 3; }
    for (const p of pkts) { if (p.type === 7) { o += p.len; continue; } stream.copy(s, o, pos, pos + p.len); o += p.len; pos += p.len; }
    sectors.push(s);
  }
  return sectors;
}
function areaToc(kind, channels, tracks, startLsn, endLsn) {
  const S = (n) => Buffer.alloc(SECTOR * n);
  const t = S(4);
  t.write(kind === 'stereo' ? 'TWOCHTOC' : 'MULCHTOC', 0, 'latin1'); t[8] = 1; t[9] = 20; t.writeUInt16BE(4, 10);
  t[20] = 4; t[21] = 2; t[32] = channels; t[68] = 0; t[69] = tracks.length; t.writeUInt32BE(startLsn, 72); t.writeUInt32BE(endLsn, 76);
  t[80] = 1; t[88] = 0x65; t[89] = 0x6e; t[90] = 2; t.writeUInt16BE(3, 128);
  const l1 = SECTOR; t.write('SACDTRL1', l1, 'latin1');
  const l2 = SECTOR * 2; t.write('SACDTRL2', l2, 'latin1');
  tracks.forEach((x, i) => {
    t.writeUInt32BE(x.lsn, l1 + 8 + 4 * i); t.writeUInt32BE(x.lsnLen, l1 + 1028 + 4 * i);
    const w = (at, f) => { t[at] = Math.floor(f / FPS / 60); t[at + 1] = Math.floor(f / FPS) % 60; t[at + 2] = f % FPS; };
    w(l2 + 8 + 4 * i, x.start); w(l2 + 8 + 1020 + 4 * i, x.frames);
  });
  const tt = SECTOR * 3; t.write('SACDTTxt', tt, 'latin1');
  let p = 8 + 2 * 255; p += (4 - (p % 4)) % 4;
  tracks.forEach((x, i) => {
    t.writeUInt16BE(p, tt + 8 + 2 * i);
    const items = [[1, x.title], [2, x.performer]].filter((a) => a[1]);
    t[tt + p] = items.length; p += 4;
    for (const [type, str] of items) { t[tt + p] = type; t[tt + p + 1] = 0x20; p += 2; const b = Buffer.from(str, 'latin1'); b.copy(t, tt + p); p += b.length + 1; p += (4 - (p % 4)) % 4; }
  });
  return t;
}
function buildIso(file) {
  const L = sigmaDelta(1000, 263), R = sigmaDelta(1500, 263);
  const st = audioSectors([L, R], 0);
  const M = [0, 1, 2, 3, 4].map((c) => sigmaDelta(500 + 250 * c, 75, 0.3));
  const mc = audioSectors(M, 0);
  const AREA1 = 540, AUD1 = 600, AREA2 = AUD1 + st.length + 10, AUD2 = AREA2 + 10;
  const sectors = new Map();
  const m = Buffer.alloc(SECTOR); m.write('SACDMTOC', 0, 'latin1'); m[8] = 1; m[9] = 20; m.writeUInt32BE(AREA1, 64); m.writeUInt32BE(AREA2, 72); m.writeUInt16BE(4, 84); m.writeUInt16BE(4, 86); m.writeUInt16BE(2021, 120); m[138] = 2;
  sectors.set(510, m);
  const tx = Buffer.alloc(SECTOR); tx.write('SACDText', 0, 'latin1'); tx.writeUInt16BE(64, 16); tx.writeUInt16BE(96, 18); tx.write('Lanterns Unplugged', 64, 'latin1'); tx.write('The Lantern Club', 96, 'latin1');
  sectors.set(511, tx);
  // track 1: frames 0..149 (2 s), track 2: 150..262 (1.5 s 1 frame)
  const sectorOfByte = (b) => AUD1 + Math.floor(b / (SECTOR - 8));
  const tracks = [{ start: 0, frames: 150, title: 'First Light', performer: 'The Lantern Club' }, { start: 150, frames: 113, title: 'Second Wind', performer: 'Guest Star' }];
  tracks.forEach((x) => { x.lsn = sectorOfByte(x.start * BPF * 2); x.lsnLen = sectorOfByte((x.start + x.frames) * BPF * 2) - x.lsn; });
  const a1 = areaToc('stereo', 2, tracks, AUD1, AUD1 + st.length - 1);
  for (let i = 0; i < 4; i++) sectors.set(AREA1 + i, a1.subarray(i * SECTOR, (i + 1) * SECTOR));
  st.forEach((s, i) => sectors.set(AUD1 + i, s));
  const a2 = areaToc('multichannel', 5, [{ start: 0, frames: 75, title: 'Surround Sound', lsn: AUD2, lsnLen: mc.length }], AUD2, AUD2 + mc.length - 1);
  for (let i = 0; i < 4; i++) sectors.set(AREA2 + i, a2.subarray(i * SECTOR, (i + 1) * SECTOR));
  mc.forEach((s, i) => sectors.set(AUD2 + i, s));
  const last = Math.max(...sectors.keys());
  const img = Buffer.alloc((last + 1) * SECTOR);
  for (const [k, v] of sectors) v.copy(img, k * SECTOR);
  fs.writeFileSync(file, img);
  return { L, R, M };
}

// a DST area: frames of varying size (DST is compressed); each frame's bytes are its number, so they can be recognised
const DST_SIZES = Array.from({ length: 60 }, (_, i) => 900 + ((i * 7919) % 2600));
function dstSectors(firstFrame) {
  const sectors = [];
  const frames = DST_SIZES.map((n, i) => Buffer.alloc(n, i & 255));
  let f = 0, off = 0;
  while (f < frames.length) {
    const s = Buffer.alloc(SECTOR); const pkts = []; const starts = [];
    let room = SECTOR - 1 - 2;                                                  // keep room for a padding packet's info
    while (f < frames.length && pkts.length < 6) {
      const isStart = off === 0, head = 2 + (isStart ? 4 : 0);
      if (room <= head + 1 || (isStart && starts.length >= 7)) break;
      const take = Math.min(frames[f].length - off, room - head, 2047);
      pkts.push({ start: isStart, data: frames[f].subarray(off, off + take) }); if (isStart) starts.push(firstFrame + f);
      room -= head + take; off += take;
      if (off === frames[f].length) { f++; off = 0; }
    }
    const used = 1 + pkts.length * 2 + starts.length * 4 + pkts.reduce((a, p) => a + p.data.length, 0);
    const pad = SECTOR - used - 2;
    const all = pad > 0 ? pkts.concat([{ start: false, data: Buffer.alloc(pad), type: 7 }]) : pkts;
    s[0] = (all.length << 5) | (starts.length << 2) | 1;
    let o = 1;
    for (const p of all) { s.writeUInt16BE((p.start ? 0x8000 : 0) | ((p.type || 2) << 11) | p.data.length, o); o += 2; }
    for (const t of starts) { s[o] = Math.floor(t / FPS / 60); s[o + 1] = Math.floor(t / FPS) % 60; s[o + 2] = t % FPS; s[o + 3] = 0; o += 4; }
    for (const p of all) { p.data.copy(s, o); o += p.data.length; }
    sectors.push(s);
  }
  return sectors;
}
function buildDstIso(file) {
  const AREA1 = 540, AUD = 600, aud = dstSectors(0);
  const img = Buffer.alloc((AUD + aud.length) * SECTOR);
  const m = Buffer.alloc(SECTOR); m.write('SACDMTOC', 0, 'latin1'); m.writeUInt32BE(AREA1, 64); m.writeUInt16BE(4, 84); m[138] = 2; m.copy(img, 510 * SECTOR);
  const a = areaToc('stereo', 2, [{ start: 0, frames: 60, title: 'Compressed', lsn: AUD, lsnLen: aud.length }], AUD, AUD + aud.length - 1);
  a[21] = 0;                                                                   // frame format 0 = DST
  a.copy(img, AREA1 * SECTOR);
  aud.forEach((s, i) => s.copy(img, (AUD + i) * SECTOR));
  fs.writeFileSync(file, img);
}

const DIR = path.join(tmp('lib'), 'Lantern Club'); fs.mkdirSync(DIR, { recursive: true });
const ISO = path.join(DIR, 'Lanterns Unplugged.iso');
const SRC = buildIso(ISO);
fs.writeFileSync(path.join(DIR, 'not-music.iso'), Buffer.alloc(SECTOR * 600));
const ISO_DST = path.join(tmp('dst'), 'dst.iso'); buildDstIso(ISO_DST);

test('readIso: album text, both areas, track times / text, DSD rate and frame format', async () => {
  const iso = await sacd.readIso(ISO);
  assert.deepEqual([iso.album, iso.artist, iso.year], ['Lanterns Unplugged', 'The Lantern Club', 2021]);
  assert.deepEqual(iso.areas.map((a) => [a.kind, a.channels, a.rate, a.dst, a.tracks.length]), [['stereo', 2, RATE, false, 2], ['multichannel', 5, RATE, false, 1]]);
  assert.deepEqual(iso.areas[0].tracks.map((t) => [t.n, t.startFrame, t.frames, t.title, t.performer]), [[1, 0, 150, 'First Light', 'The Lantern Club'], [2, 150, 113, 'Second Wind', 'Guest Star']]);
  await assert.rejects(sacd.readIso(path.join(DIR, 'not-music.iso')), /not an SACD/);
});

test('dsfStream: a DSF stream with the exact DSD bits of the track (per channel, 4096-byte blocks, LSB first), also from inside the track', async () => {
  const iso = await sacd.readIso(ISO);
  const recs = sacd.trackRecords(ISO, iso, fs.statSync(ISO), 'stereo', ff.trackId);
  const t2 = recs[1];
  const parts = []; for await (const b of sacd.dsfStream(t2, 0)) parts.push(b);
  const tmpf = path.join(tmp('dsf'), 't2.dsf'); fs.writeFileSync(tmpf, Buffer.concat(parts));
  const info = await dsdInfo(tmpf);
  assert.deepEqual([info.ok, info.rate, info.channels, info.perChannelBytes], [true, RATE, 2, 113 * BPF]);
  const dec = new DopDecoder({ path: tmpf }, 0); const got = []; for await (const c of dec.chunks()) got.push(c);   // (dsd.js reads the bits back MSB first)
  const words = Buffer.concat(got);
  for (let f = 0; f < 113 * BPF / 2; f++) {
    const a = Math.round(words.readFloatLE(f * 8) * 8388608) & 0xFFFF, b = Math.round(words.readFloatLE(f * 8 + 4) * 8388608) & 0xFFFF;
    const o = 150 * BPF + f * 2;
    if (a !== ((SRC.L[o] << 8) | SRC.L[o + 1]) || b !== ((SRC.R[o] << 8) | SRC.R[o + 1])) assert.fail('DSD word ' + f);
  }
  const p = await ff.probeTrack(tmpf);
  assert.deepEqual([p.codecName, p.channels, p.sampleRate], ['dsd_lsbf_planar', 2, RATE]); assert.ok(Math.abs(p.duration - 113 / 75) < 0.01, String(p.duration));
  // from 0.5 s into track 2 = frame 150 + 37.5 -> starts at frame 187, half a frame left for the decoder to drop
  const inf = {}; const p2 = []; for await (const b of sacd.dsfStream(t2, 0.5, inf)) p2.push(b);
  const f2 = path.join(tmp('dsf'), 'seek.dsf'); fs.writeFileSync(f2, Buffer.concat(p2));
  assert.equal((await dsdInfo(f2)).perChannelBytes, (263 - 187) * BPF); assert.ok(Math.abs(inf.skip - 0.5 / 75) < 1e-9);
});

test('DST area: a DSDIFF file with FRTE and one DSTF chunk per frame, sizes patched in, from the right frame (ffprobe reads it as DST)', async () => {
  const iso = await sacd.readIso(ISO_DST);
  assert.deepEqual(iso.areas.map((a) => [a.kind, a.dst, a.tracks.length]), [['stereo', true, 1]]);
  const [t] = sacd.trackRecords(ISO_DST, iso, fs.statSync(ISO_DST), 'stereo', ff.trackId);
  assert.deepEqual([t.codecName, t.codec], ['dst', 'DST64']);
  const r = await sacd.writeDstFile(t, 0.2, tmp('dstout'));
  const b = fs.readFileSync(r.file);
  assert.equal(b.toString('latin1', 0, 4), 'FRM8'); assert.equal(Number(b.readBigUInt64BE(4)), b.length - 12);
  const frames = []; let at = b.indexOf('DSTF'); while (at >= 0) { const n = Number(b.readBigUInt64BE(at + 4)); frames.push(b.subarray(at + 12, at + 12 + n)); at = b.indexOf('DSTF', at + 12 + n + (n & 1)); }
  assert.equal(frames.length, 60 - 15, 'frames 15..59');
  frames.forEach((f, i) => { assert.equal(f.length, DST_SIZES[15 + i]); assert.equal(f[0], (15 + i) & 255); assert.equal(f[f.length - 1], (15 + i) & 255); });
  const out = JSON.parse(require('child_process').execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-of', 'json', r.file]).toString());
  assert.equal(out.streams[0].codec_name, 'dst'); assert.equal(Number(out.streams[0].channels), 2);
  assert.ok(Math.abs(Number(out.streams[0].duration) - 45 / 75) < 0.01, 'FRTE frame count: ' + out.streams[0].duration);
  fs.unlinkSync(r.file);
});

test('library: an SACD image becomes its tracks (stereo by default, multichannel or both on request); a non-SACD .iso is skipped quietly; rescans keep them', async () => {
  const lib = new Library(tmp('db'));
  let st = await lib.scan([{ path: path.dirname(DIR), enabled: true }]);
  let list = lib.list();
  assert.equal(st.errors, 0);
  assert.deepEqual(list.map((t) => [t.title, t.artist, t.album, t.track, t.trackTotal, t.codec, t.channels, Math.round(t.duration * 75)]).sort((a, b) => a[3] - b[3]),
    [['First Light', 'The Lantern Club', 'Lanterns Unplugged', 1, 2, 'DSD64', 2, 150], ['Second Wind', 'Guest Star', 'Lanterns Unplugged', 2, 2, 'DSD64', 2, 113]]);
  const ids = list.map((t) => t.id).sort();
  await lib.scan([{ path: path.dirname(DIR), enabled: true }]);
  assert.deepEqual(lib.list().map((t) => t.id).sort(), ids, 'unchanged image: same tracks');
  lib.sacdArea = 'both';
  await lib.scan([{ path: path.dirname(DIR), enabled: true }]);
  list = lib.list();
  assert.deepEqual(list.map((t) => t.title).sort(), ['First Light', 'Second Wind', 'Surround Sound (multichannel)']);
  lib.sacdArea = 'multichannel';
  await lib.scan([{ path: path.dirname(DIR), enabled: true }]);
  assert.deepEqual(lib.list().map((t) => [t.title, t.channels, t.channelText]), [['Surround Sound', 5, '5 ch']]);
  // added by hand
  const lib2 = new Library(tmp('db2'));
  const added = await lib2.addPaths([ISO]);
  assert.deepEqual(added.map((t) => t.track), [1, 2]);
});

test('playback: an SACD track decodes through the normal decoder (gapless into the next track), seeking inside it, the multichannel area is mixed to stereo', async () => {
  const iso = await sacd.readIso(ISO);
  const recs = sacd.trackRecords(ISO, iso, fs.statSync(ISO), 'both', ff.trackId);
  const [t1, t2, m1] = recs;
  const lib = { get: (id) => recs.find((t) => t.id === id) || null };
  const run = async (first, next) => {
    const q = next ? [{ id: next.id, tag: 'b', gain: 1 }] : [];
    const parts = [], events = [];
    for await (const ev of feed({ library: lib, first, rateFor: () => 88200, getNext: () => q[0] || null, takeNext: () => q.shift() || null })) {
      if (ev.k === 'pcm') parts.push(ev.buf); else events.push(ev.k === 'end' ? `end:${Math.round(ev.frames / 88200 * 75)}` : ev.k === 'error' ? 'error:' + ev.message : ev.k);
    }
    return { pcm: Buffer.concat(parts), events };
  };
  let r = await run({ id: t1.id, tag: 'a', gain: 1 }, t2);
  assert.deepEqual(r.events, ['start', 'end:150', 'start', 'end:113', 'eoq']);
  const rms = (buf, ch, from, to) => { let e = 0, n = 0; for (let o = from * 8 + ch * 4; o < Math.min(buf.length, to * 8); o += 8) { e += buf.readFloatLE(o) ** 2; n++; } return Math.sqrt(e / n); };
  assert.ok(rms(r.pcm, 0, 20000, 120000) > 0.1 && rms(r.pcm, 1, 20000, 120000) > 0.1, 'both channels have the tone');
  // the dominant frequency of the left channel is 1 kHz (count zero crossings over 1 s)
  let zc = 0, side = 0; for (let i = 20000; i < 20000 + 88200; i++) { const v = r.pcm.readFloatLE(i * 8); const now = v > 0.05 ? 1 : v < -0.05 ? -1 : side; if (side && now !== side) zc++; side = now; }     // with a little hysteresis: DSD noise
  assert.ok(Math.abs(zc / 2 - 1000) < 20, 'left channel ~1 kHz: ' + zc / 2);
  r = await run({ id: t2.id, tag: 'a', gain: 1, startSec: 0.5 }, null);
  assert.deepEqual(r.events, ['start', 'end:76', 'eoq'], '113 frames - 37.5 = 75.5 frames left');
  assert.ok(Math.abs(r.pcm.length / 8 / 88200 - (113 / 75 - 0.5)) < 0.01);
  r = await run({ id: m1.id, tag: 'a', gain: 1 }, null);
  assert.deepEqual(r.events, ['start', 'end:75', 'eoq']);
  assert.ok(rms(r.pcm, 0, 10000, 60000) > 0.05, 'five channels mixed down to stereo');
});
