// 2.2 live format readout: the signal path (bit-perfect or what changes the samples) and the live bit rate text.
import test from 'node:test';
import assert from 'node:assert';
import { signalPath, liveTech } from '../src/ui/js/signal.js';

const flac = { codec: 'FLAC', codecName: 'flac', sampleRate: 44100, bits: 16, channels: 2, channelText: 'stereo', lossless: true, bitrate: 904 };
const ex = (o = {}) => ({ kind: 'native', rate: 44100, bits: 24, label: 'WASAPI exclusive', ...o });
const base = { track: flac, mode: 'exclusive', volume: 1, muted: false, eqOn: false, rgGain: 1, crossfade: false };

test('bit-perfect only when nothing touches the samples on the exclusive path', () => {
  let r = signalPath({ ...base, out: ex() });
  assert.deepEqual([r.bitPerfect, r.short, r.notes], [true, 'Bit-perfect', []]);
  assert.equal(signalPath({ ...base, track: { ...flac, lossless: false, codecName: 'mp3' }, out: ex() }).short, 'Bit-perfect (decoded)');
  r = signalPath({ ...base, out: ex({ rate: 48000 }) });
  assert.equal(r.bitPerfect, false); assert.equal(r.short, 'Not bit-perfect: resampled 44.1 kHz → 48 kHz');
  r = signalPath({ ...base, out: ex(), volume: 0.5, eqOn: true, rgGain: 0.5 });
  assert.equal(r.short, 'Not bit-perfect: volume at 50 % (+2 more)');
  assert.ok(r.notes.some((n) => /ReplayGain -6\.0 dB/.test(n)));
  assert.match(signalPath({ ...base, track: { ...flac, bits: 24 }, out: ex({ bits: 16 }) }).notes.join(' '), /24-bit reduced to 16-bit/);
  assert.match(signalPath({ ...base, track: { ...flac, channels: 6 }, out: ex() }).short, /5\.1 mixed down to stereo/);
  assert.match(signalPath({ ...base, out: ex(), crossfade: true }).short, /DJ crossfades/);
});

test('DSD: DoP is bit-perfect, conversion is named; shared and browser outputs are never bit-perfect', () => {
  const dsd = { ...flac, codecName: 'dsd_lsbf_planar', sampleRate: 2822400, bits: 1 };
  assert.deepEqual([signalPath({ ...base, track: dsd, out: ex({ rate: 176400, dop: true }), volume: 0.2 }).bitPerfect, signalPath({ ...base, track: dsd, out: ex({ rate: 176400, dop: true }) }).short], [true, 'Bit-perfect (DSD over PCM)']);
  assert.equal(signalPath({ ...base, track: dsd, out: ex({ rate: 176400 }) }).short, 'Not bit-perfect: DSD converted to PCM at 176.4 kHz');
  const web = signalPath({ ...base, mode: 'web', out: { kind: 'web', rate: 44100, label: 'Browser output (shared)' } });
  assert.deepEqual([web.bitPerfect, web.short], [false, 'Shared output']);
  assert.equal(signalPath({ ...base, mode: 'web', out: { kind: 'web', rate: 48000 } }).short, 'Not bit-perfect: resampled 44.1 kHz → 48 kHz');
  assert.equal(signalPath({ ...base, mode: 'shared', out: ex() }).bitPerfect, false);
  assert.deepEqual(signalPath({ ...base, track: null, out: ex() }), { bitPerfect: false, short: '', notes: [] });
});

test('liveTech: the measured bit rate replaces the file average; nothing measured = the file line', () => {
  const mp3 = { codec: 'MP3', codecName: 'mp3', bitrate: 192, sampleRate: 44100, channelText: 'stereo' };
  assert.equal(liveTech(mp3, 245), 'MP3 | 245 kbps | 44100 Hz | stereo');
  assert.equal(liveTech(mp3, null), 'MP3 | 192 kbps | 44100 Hz | stereo');
  assert.equal(liveTech(null, 5), '');
});
