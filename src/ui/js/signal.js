// The signal path and the live bit rate text of the status bar (pure: no DOM; livefmt.js shows them). Unit-tested in node.
import { techLine } from './fmt.js';

const khz = (r) => (r % 1000 ? (r / 1000).toFixed(1) : String(r / 1000)) + ' kHz';
const isDsd = (t) => !!(t && t.codecName && (t.codecName.startsWith('dsd_') || t.codecName === 'dst'));

/**
 * What happens to the samples between the file and the device.
 * o: { track, out: engine.info() ({kind: web|native, rate, bits, dop, label}), mode (exclusive|shared|web), volume, muted, eqOn, rgGain, crossfade, downmix }
 * -> { bitPerfect, short, notes: [..] }
 */
export function signalPath(o) {
  const t = o.track, out = o.out || {}, notes = [];
  if (!t) return { bitPerfect: false, short: '', notes };
  if (out.dop) return { bitPerfect: true, short: 'Bit-perfect (DSD over PCM)', notes: ['The DSD bits go to the DAC unchanged (DoP). Volume, EQ and ReplayGain are not applied.'] };
  const src = isDsd(t) ? 0 : Number(t.sampleRate) || 0;
  if (out.kind === 'web') notes.push('The browser output mixes through Windows (shared): never bit-perfect. WASAPI exclusive is (Settings › Output).');
  if (o.mode === 'shared') notes.push('WASAPI shared: Windows mixes the sound with other programs.');
  if (isDsd(t)) notes.push(`DSD converted to PCM at ${khz(out.rate || 176400)}.`);
  else if (src && out.rate && src !== out.rate) notes.push(`Resampled from ${khz(src)} to ${khz(out.rate)}.`);
  if (t.channels > 2) notes.push(`${t.channels === 6 ? '5.1' : t.channels + ' channels'} mixed down to stereo.`);
  else if (t.channels === 1) notes.push('Mono played on both channels.');
  const vol = o.muted ? 0 : Number(o.volume);
  if (vol < 0.999) notes.push(`Volume at ${Math.round(vol * 100)} %.`);
  if (o.eqOn) notes.push('The equaliser is on.');
  if (o.rgGain != null && Math.abs(o.rgGain - 1) > 1e-6) notes.push(`ReplayGain ${(20 * Math.log10(o.rgGain)).toFixed(1)} dB.`);
  if (o.crossfade) notes.push('The DJ crossfades tracks.');
  if (out.kind === 'native' && out.bits && t.bits && t.bits > 1 && out.bits < t.bits) notes.push(`${t.bits}-bit reduced to ${out.bits}-bit (dithered).`);
  const lossy = !t.lossless;
  const bitPerfect = notes.length === 0 && out.kind === 'native';
  const changes = notes.filter((n) => !/^The browser output|^WASAPI shared/.test(n));
  const first = changes.length ? changes[0].replace(/\.$/, '').replace(/^Resampled from (.*) to (.*)$/, 'resampled $1 → $2') : '';
  const short = bitPerfect ? (lossy ? 'Bit-perfect (decoded)' : 'Bit-perfect')
    : !changes.length ? 'Shared output'
      : `Not bit-perfect: ${/^[A-Z][A-Z0-9]/.test(first) ? first : first[0].toLowerCase() + first.slice(1)}${changes.length > 1 ? ` (+${changes.length - 1} more)` : ''}`;
  return { bitPerfect, short, notes };
}

/** "MP3 | 245 kbps now | 44100 Hz | stereo" */
export function liveTech(t, kbps) {
  const base = techLine(t);
  if (!t || kbps == null || !t.bitrate) return base;
  return base.replace(`${t.bitrate} kbps`, `${kbps} kbps`);
}

