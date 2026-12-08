'use strict';
// 2.2 DSD: the DSF / DFF readers, DoP packing, DoP through the native helper (bit for bit, markers, DSD silence), PCM conversion options.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const ff = require('../src/server/ffmpeg');
const { dsdInfo, DopDecoder, dopRate, dopLevel, REV } = require('../src/server/dsd');
const { NativeEngine } = require('../src/server/native');
const { feed, decoderArgs } = require('../src/server/feeder');

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), 'dsd-' + p + '-'));
const HELPER = path.join(tmp('bin'), 'prism-audio');
execFileSync('gcc', ['-O2', '-o', HELPER, path.join(__dirname, '..', 'native', 'prism-audio.c'), '-lm', '-lpthread'], { stdio: 'inherit' });

const RATE = 2822400, SECS = 2;
const BYTES = (RATE / 8) * SECS;                       // DSD bytes per channel
// the DSD bits of each channel, most significant bit = first in time. A sigma-delta-ish but deterministic pattern with every byte value present.
function source() {
  const L = Buffer.alloc(BYTES), R = Buffer.alloc(BYTES);
  let x = 12345;
  for (let i = 0; i < BYTES; i++) { x = (x * 1103515245 + 12345) >>> 0; L[i] = (x >>> 16) & 255; R[i] = (i * 37 + (x >>> 24)) & 255; }
  return { L, R };
}
const SRC = source();

function writeDsf(file, { L, R }) {
  const block = 4096, blocks = Math.ceil(BYTES / block);
  const data = Buffer.alloc(blocks * block * 2);
  for (let b = 0; b < blocks; b++) for (let i = 0; i < block; i++) {
    const p = b * block + i; if (p >= BYTES) break;
    data[b * block * 2 + i] = REV[L[p]]; data[b * block * 2 + block + i] = REV[R[p]];          // LSB first on disk
  }
  const h = Buffer.alloc(28 + 52 + 12);
  h.write('DSD ', 0, 'latin1'); h.writeBigUInt64LE(28n, 4); h.writeBigUInt64LE(BigInt(h.length + data.length), 12); h.writeBigUInt64LE(0n, 20);
  h.write('fmt ', 28, 'latin1'); h.writeBigUInt64LE(52n, 32); h.writeUInt32LE(1, 40); h.writeUInt32LE(0, 44); h.writeUInt32LE(2, 48); h.writeUInt32LE(2, 52);
  h.writeUInt32LE(RATE, 56); h.writeUInt32LE(1, 60); h.writeBigUInt64LE(BigInt(BYTES * 8), 64); h.writeUInt32LE(block, 72);
  h.write('data', 80, 'latin1'); h.writeBigUInt64LE(BigInt(12 + data.length), 84);
  fs.writeFileSync(file, Buffer.concat([h, data]));
}
function writeDff(file, { L, R }) {
  const ck = (id, body) => { const h = Buffer.alloc(12); h.write(id, 0, 'latin1'); h.writeBigUInt64BE(BigInt(body.length), 4); return Buffer.concat([h, body, body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]); };
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const fs_ = ck('FS  ', u32(RATE));
  const chnl = ck('CHNL', Buffer.concat([Buffer.from([0, 2]), Buffer.from('SLFTSRGT', 'latin1')]));
  const cmpr = ck('CMPR', Buffer.concat([Buffer.from('DSD ', 'latin1'), Buffer.from([14]), Buffer.from('not compressed', 'latin1'), Buffer.alloc(1)]));
  const prop = ck('PROP', Buffer.concat([Buffer.from('SND ', 'latin1'), fs_, chnl, cmpr]));
  const inter = Buffer.alloc(BYTES * 2); for (let i = 0; i < BYTES; i++) { inter[i * 2] = L[i]; inter[i * 2 + 1] = R[i]; }
  const ver = ck('FVER', Buffer.from([1, 5, 0, 0]));
  const body = Buffer.concat([Buffer.from('DSD ', 'latin1'), ver, prop, ck('DSD ', inter)]);
  const h = Buffer.alloc(12); h.write('FRM8', 0, 'latin1'); h.writeBigUInt64BE(BigInt(body.length), 4);
  fs.writeFileSync(file, Buffer.concat([h, body]));
}
/** DoP float frames -> [{mark, l, r}] (24-bit values) */
function unpack(buf) {
  const out = [];
  for (let o = 0; o + 8 <= buf.length; o += 8) {
    const a = Math.round(buf.readFloatLE(o) * 8388608) & 0xFFFFFF, b = Math.round(buf.readFloatLE(o + 4) * 8388608) & 0xFFFFFF;
    out.push({ mark: a >> 16, ml: a >> 16, mr: b >> 16, l: a & 0xFFFF, r: b & 0xFFFF });
  }
  return out;
}
const want = (i) => ({ l: (SRC.L[i * 2] << 8) | SRC.L[i * 2 + 1], r: (SRC.R[i * 2] << 8) | SRC.R[i * 2 + 1] });

const DIR = tmp('files'), DSF = path.join(DIR, 'a.dsf'), DFF = path.join(DIR, 'b.dff');
writeDsf(DSF, SRC); writeDff(DFF, SRC);

test('dsdInfo reads DSF and DFF headers; ffprobe agrees on what they are', async () => {
  const a = await dsdInfo(DSF), b = await dsdInfo(DFF);
  assert.deepEqual([a.ok, a.kind, a.rate, a.channels, a.perChannelBytes, a.lsbFirst], [true, 'dsf', RATE, 2, BYTES, true]);
  assert.deepEqual([b.ok, b.kind, b.rate, b.channels, b.perChannelBytes, b.dst], [true, 'dff', RATE, 2, BYTES, false]);
  assert.equal(dopRate(RATE), 176400); assert.equal(dopRate(RATE * 2), 352800);
  const pa = await ff.probeTrack(DSF), pb = await ff.probeTrack(DFF);
  assert.deepEqual([pa.codecName, pa.sampleRate, pa.channels], ['dsd_lsbf_planar', RATE, 2]);
  assert.deepEqual([pb.codecName, pb.sampleRate, pb.channels], ['dsd_msbf', RATE, 2]);
  assert.ok(Math.abs(pa.duration - SECS) < 0.01 && Math.abs(pb.duration - SECS) < 0.01);
  assert.equal((await dsdInfo(path.join(__dirname, 'fixtures', 'Sigma Delta', 'One Bit', '01 One Bit Wonder.dsf'))).ok, true, 'the fixture made by dsd_gen.c too');
});

test('DopDecoder: every DoP word carries the right 16 bits (DSF bit order reversed, DFF de-interleaved), markers alternate 05 / FA, seeking and cue ranges', async () => {
  for (const file of [DSF, DFF]) {
    const dec = new DopDecoder({ path: file }, 0);
    const parts = []; for await (const c of dec.chunks()) parts.push(c);
    const fr = unpack(Buffer.concat(parts));
    assert.equal(fr.length, BYTES / 2, file);
    for (let i = 0; i < fr.length; i++) {
      const w = want(i);
      if (fr[i].l !== w.l || fr[i].r !== w.r || fr[i].ml !== fr[i].mr || fr[i].ml !== (i % 2 ? 0xFA : 0x05)) assert.fail(`${path.basename(file)} frame ${i}: ${JSON.stringify(fr[i])} != ${JSON.stringify(w)}`);
    }
    assert.equal(await dec.exited, 0);
    // from 0.5 s, and a cue track from 0.25 s to 1.0 s
    const at = new DopDecoder({ path: file }, 0.5); const p2 = []; for await (const c of at.chunks()) p2.push(c);
    const f2 = unpack(Buffer.concat(p2)), first = (RATE / 8) * 0.5 / 2;
    assert.equal(f2.length, BYTES / 2 - first); assert.deepEqual({ l: f2[0].l, r: f2[0].r }, want(first));
    const cue = new DopDecoder({ path: file, cueStart: 0.25, cueEnd: 1.0 }, 0); const p3 = []; for await (const c of cue.chunks()) p3.push(c);
    const f3 = unpack(Buffer.concat(p3));
    assert.equal(f3.length, 176400 * 0.75); assert.deepEqual({ l: f3[0].l, r: f3[0].r }, want(176400 * 0.25));
  }
  assert.equal(dopLevel(0x6969 / 8388608), 0, 'DSD silence is level 0'); assert.equal(dopLevel(0xFFFF / 8388608), 1); assert.equal(dopLevel(0), -1);
});

test('native DoP: the DAC gets the 16 DSD bits unchanged under alternating markers, at DSD/16 Hz, 24 bits; volume, EQ and ReplayGain do not touch them', async () => {
  const sink = path.join(tmp('sink'), 'o.raw');
  process.env.PRISM_SINK_FILE = sink; process.env.PRISM_SINK_FAST = '1';
  const t = await ff.probeTrack(DSF);
  const lib = { get: (id) => (id === t.id ? t : null) };
  const eng = new NativeEngine({ library: lib, bin: HELPER });
  const events = []; eng.on('event', (e) => { if (e.t !== 'pos') events.push(e); });
  try {
    await eng.start({ id: t.id, tag: 'x', gain: 0.3, startSec: 0 }, { mode: 'exclusive', bits: 16, volume: 0.2, eq: { enabled: true, preamp: -6, gains: [12, 0, 0, 0, 0, 0, 0, 0, 0, -12] }, dsd: { mode: 'dop' } });
    assert.deepEqual([eng.dev.rate, eng.dev.dop, eng.dev.bits], [176400, true, 24], JSON.stringify(eng.dev));
    for (let i = 0; i < 200 && !events.some((e) => e.t === 'eoq'); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(events.some((e) => e.t === 'eoq'), JSON.stringify(events));
    await new Promise((r) => setTimeout(r, 200));
  } finally { await eng.close(); delete process.env.PRISM_SINK_FILE; delete process.env.PRISM_SINK_FAST; }
  const b = fs.readFileSync(sink), n = Math.floor(b.length / 8);
  const frames = []; for (let i = 0; i < n; i++) frames.push({ l: (b.readInt32LE(i * 8) >> 8) & 0xFFFFFF, r: (b.readInt32LE(i * 8 + 4) >> 8) & 0xFFFFFF });
  // markers alternate on every frame, silence included
  for (let i = 1; i < frames.length; i++) {
    const m = frames[i].l >> 16, p = frames[i - 1].l >> 16;
    if (!((m === 0x05 && p === 0xFA) || (m === 0xFA && p === 0x05)) || (frames[i].r >> 16) !== m) assert.fail(`marker at frame ${i}: ${m.toString(16)} after ${p.toString(16)}`);
  }
  // before the music: DSD silence; then the music exactly; after it: DSD silence again
  const start = frames.findIndex((f) => (f.l & 0xFFFF) !== 0x6969 || (f.r & 0xFFFF) !== 0x6969);
  assert.ok(start >= 0);
  assert.ok(frames.slice(0, start).every((f) => (f.l & 0xFFFF) === 0x6969));
  for (let i = 0; i < BYTES / 2; i++) {
    const f = frames[start + i], w = want(i);
    if (!f || (f.l & 0xFFFF) !== w.l || (f.r & 0xFFFF) !== w.r) assert.fail(`DSD word ${i}: ${f ? [(f.l & 0xFFFF).toString(16), (f.r & 0xFFFF).toString(16)] : 'missing'} != ${[w.l.toString(16), w.r.toString(16)]}`);
  }
  assert.ok(frames.slice(start + BYTES / 2).every((f) => (f.l & 0xFFFF) === 0x6969 && (f.r & 0xFFFF) === 0x6969), 'silence after the end');
});

test('DoP is only used where it can work; PCM conversion: rate setting and the optional low-pass', async () => {
  const t = await ff.probeTrack(DSF), f = await ff.probeTrack(path.join(__dirname, 'fixtures', 'Aurora Fox', 'Crimson Tide', fs.readdirSync(path.join(__dirname, 'fixtures', 'Aurora Fox', 'Crimson Tide')).find((x) => /\.flac$/.test(x))));
  const eng = new NativeEngine({ library: { get: () => null }, bin: HELPER });
  eng.caps = [44100, 88200, 176400, 352800];
  eng.cfg = { mode: 'exclusive', matchRate: true, dsd: { mode: 'dop' } };
  assert.equal(eng.dopFor(t), true); assert.equal(eng.rateFor(t), 176400);
  assert.equal(eng.dopFor(f), false, 'not DSD');
  assert.equal(eng.dopFor(Object.assign({}, t, { channels: 6 })), false, 'multichannel');
  assert.equal(eng.dopFor(Object.assign({}, t, { codecName: 'dst' })), false, 'DST');
  eng.cfg.mode = 'shared'; assert.equal(eng.dopFor(t), false, 'shared mode');
  eng.cfg = { mode: 'exclusive', matchRate: true, dsd: { mode: 'dop' } }; eng.caps = [44100, 96000];
  assert.equal(eng.dopFor(t), false, 'the DAC does not take 176.4 kHz');
  eng.cfg = { mode: 'exclusive', matchRate: true, dsd: { mode: 'pcm', pcmRate: 352800 } }; eng.caps = [44100, 88200, 176400, 352800];
  assert.equal(eng.dopFor(t), false); assert.equal(eng.rateFor(t), 352800);
  eng.cfg.dsd.pcmRate = 88200; assert.equal(eng.rateFor(t), 88200);
  eng.cfg.dsd.pcmRate = 0; assert.equal(eng.rateFor(t), 176400);
  // the low-pass is in the ffmpeg filter chain, and the result is audible PCM (1 kHz left / 1.5 kHz right test tones of the fixture survive a 30 kHz filter)
  const args = decoderArgs(t, 0, 176400, null, { lowpass: 30000 }).join(' ');
  assert.match(args, /lowpass=f=30000:p=2,lowpass=f=30000:p=2/);
  assert.doesNotMatch(decoderArgs(t, 0, 176400, null, { lowpass: 12345 }).join(' '), /lowpass/, 'only the offered values');
  const fx = await ff.probeTrack(path.join(__dirname, 'fixtures', 'Sigma Delta', 'One Bit', '01 One Bit Wonder.dsf'));
  const parts = [];
  for await (const ev of feed({ library: { get: () => fx }, first: { id: fx.id, tag: 'a' }, rateFor: () => 176400, getNext: () => null, takeNext: () => null, dsd: { lowpass: 30000 } })) if (ev.k === 'pcm') parts.push(ev.buf);
  const pcm = Buffer.concat(parts);
  let e = 0; for (let o = 0; o + 4 <= pcm.length; o += 8) e += pcm.readFloatLE(o) ** 2;
  assert.ok(Math.sqrt(e / (pcm.length / 8)) > 0.05, 'the tone is there');
});
