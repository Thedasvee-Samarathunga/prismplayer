'use strict';
// 2.2 surround: DTS hidden in WAV files (16-bit and the DTS-CD 14-bit packing) is recognised and decoded; the tag editor leaves such files alone;
// the three surround-to-stereo modes give different, unclipped stereo.
const test = require('node:test'), assert = require('node:assert');
const fs = require('fs'), os = require('os'), path = require('path');
const { execFileSync } = require('child_process');
const ff = require('../src/server/ffmpeg');
const tags = require('../src/server/tags');
const { feed, decoderArgs } = require('../src/server/feeder');

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'surround-'));
// a 5.1 DTS stream at the DTS-CD bit rate (its frames are a multiple of 7 bytes, so the 14-bit packing lines up as on a real disc)
const DTS = path.join(DIR, 'five.dts');
execFileSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=440:d=3:sample_rate=44100', '-f', 'lavfi', '-i', 'sine=660:d=3:sample_rate=44100', '-f', 'lavfi', '-i', 'sine=880:d=3:sample_rate=44100',
  '-filter_complex', '[0][1][2][0][1][2]amerge=inputs=6,channelmap=channel_layout=5.1[a]', '-map', '[a]', '-c:a', 'dca', '-strict', '-2', '-b:a', '1234800', '-f', 'dts', DTS]);
function wav(data) { const h = Buffer.alloc(44); h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8); h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(2, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(176400, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40); return Buffer.concat([h, data]); }
const be = fs.readFileSync(DTS);
const le16 = Buffer.from(be); for (let i = 0; i + 1 < le16.length; i += 2) { const t = le16[i]; le16[i] = le16[i + 1]; le16[i + 1] = t; }
const W16 = path.join(DIR, 'dts16.wav'); fs.writeFileSync(W16, wav(le16));
const bits = []; for (const b of be) for (let k = 7; k >= 0; k--) bits.push((b >> k) & 1);
const words = Math.floor(bits.length / 14), w14 = Buffer.alloc(words * 2);
for (let w = 0; w < words; w++) { let v = 0; for (let k = 0; k < 14; k++) v = (v << 1) | bits[w * 14 + k]; if (v & 0x2000) v |= 0xC000; w14.writeUInt16LE(v, w * 2); }
const W14 = path.join(DIR, 'dts14.wav'); fs.writeFileSync(W14, wav(w14));

const pcmOf = async (t, downmix) => { const parts = []; for await (const ev of feed({ library: { get: () => t }, first: { id: t.id, tag: 'a' }, rateFor: () => 44100, getNext: () => null, takeNext: () => null, downmix })) if (ev.k === 'pcm') parts.push(ev.buf); return Buffer.concat(parts); };
const stats = (b) => { let e = 0, m = 0, d = 0; for (let o = 0; o + 8 <= b.length; o += 8) { const l = b.readFloatLE(o), r = b.readFloatLE(o + 4); e += l * l + r * r; m = Math.max(m, Math.abs(l), Math.abs(r)); d += (l - r) ** 2; } const n = b.length / 8; return { rms: Math.sqrt(e / n / 2), peak: m, diff: Math.sqrt(d / n) }; };

test('DTS in WAV (16-bit and 14-bit DTS-CD packing): recognised as 5.1 DTS, labelled, decoded to a tone instead of noise', async () => {
  for (const f of [W16, W14]) {
    const t = await ff.probeTrack(f);
    assert.deepEqual([t.codecName, t.codec, t.channels], ['dts', 'DTS in WAV', 6], f);
    const s = stats(await pcmOf(t, 'standard'));
    assert.ok(s.rms > 0.05 && s.rms < 0.5 && s.peak <= 1, JSON.stringify(s));
  }
  // as noise it would be: the raw words of the file read as PCM are loud and full scale
  const raw = fs.readFileSync(W16).subarray(44); let e = 0; for (let o = 0; o + 2 <= raw.length; o += 2) e += (raw.readInt16LE(o) / 32768) ** 2;
  assert.ok(Math.sqrt(e / (raw.length / 2)) > 0.4, 'the same bytes as PCM are loud noise');
});

test('the tag editor does not rewrite a WAV with DTS inside (its header would change)', async () => {
  const t = await ff.probeTrack(W16);
  const before = fs.readFileSync(W16);
  await assert.rejects(tags.writeTags(W16, { title: 'x' }, t), (e) => e.code === 'unsupported' && /DTS or Dolby/.test(e.message));
  assert.ok(before.equals(fs.readFileSync(W16)));
});

test('surround to stereo: standard / with LFE / Dolby Pro Logic II give different stereo, none clips; stereo files are untouched', async () => {
  const t = await ff.probeTrack(DTS);
  const a = stats(await pcmOf(t, 'standard')), b = stats(await pcmOf(t, 'lfe')), c = stats(await pcmOf(t, 'dplii'));
  for (const s of [a, b, c]) assert.ok(s.peak <= 1 && s.rms > 0.05, JSON.stringify(s));
  assert.notEqual(a.rms.toFixed(4), c.rms.toFixed(4), 'Pro Logic II is a different mix');
  assert.ok(Math.abs(a.diff - c.diff) > 0.001, 'and puts different things in left and right');
  const st = { channels: 2, path: '/x.flac', codecName: 'flac' };
  assert.doesNotMatch(decoderArgs(st, 0, 44100, null, null, null, 'dplii').join(' '), /matrix_encoding/, 'stereo is never remixed');
  assert.match(decoderArgs(t, 0, 44100, null, null, null, 'dplii').join(' '), /aresample=ochl=stereo:matrix_encoding=dplii/);
  assert.match(decoderArgs(t, 0, 44100, null, null, null, 'lfe').join(' '), /lfe_mix_level=0\.7071/);
  assert.doesNotMatch(decoderArgs(t, 0, 44100, null, null, null, 'standard').join(' '), /ochl/, 'standard = what ffmpeg -ac 2 does, as before');
});
