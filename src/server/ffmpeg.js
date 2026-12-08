'use strict';
// Everything that talks to ffmpeg / ffprobe: probing tags, extracting covers, decoding to PCM.
const { execFile, spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const IS_WIN = process.platform === 'win32';

// ---------------------------------------------------------------------------------------------
// Locating the binaries: env override -> bundled (resources / vendor) -> PATH
// ---------------------------------------------------------------------------------------------
function findBin(name) {
  const exe = IS_WIN ? name + '.exe' : name;
  const envKey = name === 'ffmpeg' ? 'PRISM_FFMPEG' : 'PRISM_FFPROBE';
  if (process.env[envKey] && fs.existsSync(process.env[envKey])) return process.env[envKey];
  const candidates = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'ffmpeg', exe));
  candidates.push(path.join(__dirname, '..', '..', 'vendor', 'ffmpeg', exe));
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return name; // rely on PATH
}
const FFMPEG = findBin('ffmpeg');
const FFPROBE = findBin('ffprobe');

// ---------------------------------------------------------------------------------------------
// Formats
// ---------------------------------------------------------------------------------------------
const AUDIO_EXT = new Set([
  '.mp3', '.flac', '.wav', '.wave', '.aac', '.m4a', '.m4b', '.alac', '.ogg', '.oga', '.opus', '.spx',
  '.dsf', '.dff', '.wv', '.ape', '.wma', '.mpc', '.mp2', '.tta', '.aiff', '.aif', '.aifc', '.mka', '.ac3', '.dts', '.w64',
, '.iso']);
const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);
const MIME = {
  '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.wave': 'audio/wav',
  '.aac': 'audio/aac', '.m4a': 'audio/mp4', '.m4b': 'audio/mp4', '.ogg': 'audio/ogg', '.oga': 'audio/ogg',
  '.opus': 'audio/ogg', '.mka': 'audio/x-matroska',
};

function isAudioFile(p) { return AUDIO_EXT.has(path.extname(p).toLowerCase()); }
function isCueFile(p) { return path.extname(p).toLowerCase() === '.cue'; }
function isImageFile(p) { return IMAGE_EXT.has(path.extname(p).toLowerCase()); }

// Codecs Chromium (Electron) can play straight from the file. Everything else goes through ffmpeg.
const NATIVE_CODECS = new Set(['mp3', 'flac', 'aac', 'vorbis', 'opus', 'pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_u8']);
const NATIVE_EXT = new Set(['.mp3', '.flac', '.wav', '.wave', '.aac', '.m4a', '.m4b', '.ogg', '.oga', '.opus']);

function trackId(file) {
  return crypto.createHash('sha1').update(path.resolve(file)).digest('hex').slice(0, 12);
}

// Background work (reading tags while scanning, cover pictures, loudness scans, pre-decoding the next tracks) runs at a LOWER priority, so on a busy PC it
// can never slow down the decoder of the track that is playing or starting.
const os = require('os');
function lowPriority(child) {
  try { if (child && child.pid) os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* not allowed / already gone */ }
  return child;
}
function execFileP(bin, args, opts) {
  return new Promise((resolve, reject) => {
    const o = Object.assign({ maxBuffer: 32 * 1024 * 1024, windowsHide: true, encoding: 'utf8' }, opts);
    const low = o.low; delete o.low;
    const cp = execFile(bin, args, o, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); } else resolve({ stdout, stderr });
    });
    if (low) lowPriority(cp);
  });
}

// ---------------------------------------------------------------------------------------------
// Probing
// ---------------------------------------------------------------------------------------------
/**
 * The real bit rate around `sec` seconds into a track (kbit/s), measured from the packets of a 2-second window (VBR MP3 / AAC / Opus, FLAC ...).
 * null when it cannot be measured (DSD, SACD images, PCM is constant anyway). Remembered per track and 2-second slot.
 */
const brCache = new Map();
async function bitrateAt(track, sec) {
  if (!track || track.sacd || !track.codecName || /^(pcm_|dsd_)/.test(track.codecName) || track.codecName === 'dst') return null;
  const at = Math.max(0, Math.floor((Number(sec) || 0) / 2) * 2), start = (track.cueStart > 0 ? track.cueStart : 0) + at;
  const key = `${track.id}|${track.mtime || 0}|${at}`;
  if (brCache.has(key)) return brCache.get(key);
  let kbps = null;
  try {
    const { stdout } = await execFileP(FFPROBE, ['-v', 'error', '-select_streams', 'a:0', '-read_intervals', `${start.toFixed(3)}%+2`, '-show_entries', 'packet=size,duration_time', '-of', 'csv=p=0', track.path], { timeout: 8000, low: true });
    let bytes = 0, dur = 0;
    for (const line of String(stdout).split(/\r?\n/)) { const [d, s] = line.split(','); const dd = parseFloat(d), ss = parseInt(s, 10); if (dd > 0 && ss > 0) { dur += dd; bytes += ss; } }
    if (dur > 0.2) kbps = Math.round((bytes * 8) / dur / 1000);
  } catch (_) { kbps = null; }
  brCache.set(key, kbps);
  if (brCache.size > 400) brCache.delete(brCache.keys().next().value);
  return kbps;
}

async function probeRaw(file) {
  const { stdout } = await execFileP(FFPROBE, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
  ], { timeout: 30000, low: true });
  return JSON.parse(stdout);
}

function lowerKeys(o) {
  const r = {};
  if (o) for (const k of Object.keys(o)) r[k.toLowerCase()] = String(o[k]).trim();
  return r;
}

function firstInt(s) {
  const m = /(\d+)/.exec(s || '');
  return m ? parseInt(m[1], 10) : 0;
}
function parseOf(s) { // "3/12" -> [3,12]
  const m = /^\s*(\d+)\s*(?:\/\s*(\d+))?/.exec(s || '');
  return m ? [parseInt(m[1], 10), m[2] ? parseInt(m[2], 10) : 0] : [0, 0];
}
function parseGain(s) {
  if (!s) return null;
  const m = /(-?\d+(?:\.\d+)?)/.exec(s);
  return m ? parseFloat(m[1]) : null;
}

function parsePeak(s) {
  const v = parseFloat(s);
  return isFinite(v) && v > 0 ? v : null;
}
// Opus stores gain as Q7.8 fixed point relative to -23 LUFS; ReplayGain's reference is -18 LUFS, hence +5 dB
function r128(s) {
  if (s == null || s === '') return null;
  const v = parseInt(s, 10);
  return isFinite(v) ? Math.round((v / 256 + 5) * 100) / 100 : null;
}
function firstNum(...v) { for (const x of v) if (x != null) return x; return null; }

function dsdLabel(rate) {
  const mult = Math.round(rate / 44100);
  return mult >= 64 ? 'DSD' + mult : 'DSD';
}

function codecLabel(codecName, ext, sampleRate, formatName) {
  const c = codecName || '';
  if (c.startsWith('dsd_')) return dsdLabel(sampleRate * 8);
  if (c.startsWith('pcm_')) return /aif/.test(formatName || '') || /^\.aif/.test(ext) ? 'AIFF' : 'WAV';
  switch (c) {
    case 'mp3': return 'MP3';
    case 'mp2': return 'MP2';
    case 'flac': return 'FLAC';
    case 'aac': return 'AAC';
    case 'alac': return 'ALAC';
    case 'vorbis': return 'Vorbis';
    case 'opus': return 'Opus';
    case 'wavpack': return 'WavPack';
    case 'ape': return 'APE';
    case 'tta': return 'TTA';
    case 'musepack7': case 'musepack8': return 'Musepack';
    case 'wmav1': case 'wmav2': case 'wmapro': case 'wmalossless': return 'WMA';
    case 'ac3': return 'AC3';
    case 'dts': return /^\.wav/.test(ext) ? 'DTS in WAV' : 'DTS';                     // a DTS-CD rip: DTS audio inside what looks like a 16-bit WAV (ffmpeg detects it)
    case 'eac3': return 'E-AC3';
    case 'truehd': return 'TrueHD';
    default: return (c || ext.replace('.', '') || '?').toUpperCase();
  }
}

const LOSSLESS = (c) => /^(flac|alac|wavpack|ape|tta|wmalossless)$/.test(c) || c.startsWith('pcm_') || c.startsWith('dsd_');

function channelText(n, layout) {
  if (n === 1) return 'mono';
  if (n === 2) return 'stereo';
  return layout || (n + ' ch');
}

function normalizeProbe(p, file, stat) {
  const streams = p.streams || [];
  const a = streams.find((s) => s.codec_type === 'audio');
  if (!a) throw new Error('no audio stream');
  const fmt = p.format || {};
  const tags = Object.assign({}, lowerKeys(a.tags), lowerKeys(fmt.tags)); // format tags win
  const ext = path.extname(file).toLowerCase();

  const codecName = a.codec_name || '';
  const isDsd = codecName.startsWith('dsd_');
  const sampleRate = parseInt(a.sample_rate || '0', 10) || 0;
  let bits = parseInt(a.bits_per_raw_sample || '0', 10) || parseInt(a.bits_per_sample || '0', 10) || 0;
  if (!bits && /s16/.test(a.sample_fmt || '')) bits = 16;
  if (!bits && /s32|flt/.test(a.sample_fmt || '')) bits = 32;
  if (isDsd) bits = 1;
  if (!LOSSLESS(codecName)) bits = 0; // bit depth is meaningless for lossy codecs
  const channels = a.channels || 2;
  const duration = parseFloat(a.duration) > 0 ? parseFloat(a.duration) : (parseFloat(fmt.duration) || 0);
  let bitrate = parseInt(fmt.bit_rate || a.bit_rate || '0', 10) || 0;
  if (!bitrate && duration > 0 && stat) bitrate = Math.round((stat.size * 8) / duration);

  const [trackNo, trackTotal0] = parseOf(tags.track || tags.tracknumber);
  const [discNo, discTotal0] = parseOf(tags.disc || tags.discnumber);
  const trackTotal = trackTotal0 || firstInt(tags.tracktotal || tags.totaltracks), discTotal = discTotal0 || firstInt(tags.disctotal || tags.totaldiscs);      // Vorbis comments keep the totals in their own fields
  const hasCover = streams.some((s) => s.codec_type === 'video' && s.disposition && s.disposition.attached_pic === 1);

  const nativeOk = NATIVE_CODECS.has(codecName) && NATIVE_EXT.has(ext) && channels <= 2 && sampleRate <= 192000;

  return {
    id: trackId(file),
    path: path.resolve(file),
    title: tags.title || path.basename(file, path.extname(file)),
    hasTitle: !!tags.title,
    artist: tags.artist || tags.album_artist || tags.albumartist || '',
    albumArtist: tags.album_artist || tags.albumartist || '',
    album: tags.album || '',
    year: firstInt(tags.date || tags.year || tags.originaldate || tags.originalyear),
    genre: tags.genre || '',
    composer: tags.composer || '',
    comment: tags.comment || '',
    rating: ratingOf(tags),
    track: trackNo, trackTotal, disc: discNo, discTotal,
    duration,
    codecName,
    codec: codecLabel(codecName, ext, sampleRate, fmt.format_name),
    lossless: LOSSLESS(codecName),
    bitrate: Math.round(bitrate / 1000), // kbps
    sampleRate: isDsd ? sampleRate * 8 : sampleRate,
    bits,
    channels,
    channelText: channelText(channels, a.channel_layout),
    hasCover,
    native: nativeOk,
    rgTrack: firstNum(parseGain(tags.replaygain_track_gain), r128(tags.r128_track_gain)),
    rgAlbum: firstNum(parseGain(tags.replaygain_album_gain), r128(tags.r128_album_gain)),
    rgTrackPeak: parsePeak(tags.replaygain_track_peak),
    rgAlbumPeak: parsePeak(tags.replaygain_album_peak),
    size: stat ? stat.size : 0,
    mtime: stat ? Math.floor(stat.mtimeMs) : 0,
    cueText: tags.cuesheet && tags.cuesheet.length < 200000 ? tags.cuesheet : '',     // a cue sheet stored inside the file's tags
  };
}

async function probeTrack(file) {
  const [stat, raw] = await Promise.all([fs.promises.stat(file), probeRaw(file)]);
  const t = normalizeProbe(raw, file, stat);
  if (!t.rating && /\.(mp3|aiff?|wav)$/i.test(file)) t.rating = await popmRating(file).catch(() => 0);       // ID3 POPM: ffprobe does not show it
  return t;
}

// ---------------------------------------------------------------------------------------------
// Ratings (0 = none, 1..5 stars): Vorbis / APE "RATING" (1-5 or 0-100), FMPS_RATING (0.0-1.0), MP4 "rate" (0-100), ID3 POPM (0-255, the Windows steps)
// ---------------------------------------------------------------------------------------------
function ratingOf(tags) {
  const num = (v) => { const n = parseFloat(String(v == null ? '' : v).replace(',', '.')); return Number.isFinite(n) ? n : null; };
  const f = num(tags.fmps_rating);
  if (f != null && f > 0 && f <= 1) return Math.max(1, Math.round(f * 5));
  for (const k of ['rating', 'rate', 'rating wmp']) {
    const v = num(tags[k]);
    if (v == null || v <= 0) continue;
    if (v <= 5) return Math.round(v);
    if (v <= 100) return Math.max(1, Math.round(v / 20));
    if (v <= 255) return popmStars(v);
  }
  return 0;
}
const popmStars = (b) => (!b ? 0 : b < 32 ? 1 : b < 96 ? 2 : b < 160 ? 3 : b < 224 ? 4 : 5);
/** the star rating of the first POPM frame of the ID3v2 tag at the start of a file (or in the "id3 " chunk of a WAV / AIFF) */
async function popmRating(file) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const head = Buffer.alloc(12); await fd.read(head, 0, 12, 0);
    let at = 0;
    if (head.toString('latin1', 0, 3) !== 'ID3') {                         // WAV / AIFF: look for an "id3 " / "ID3 " chunk
      if (!/^(RIFF|FORM)$/.test(head.toString('latin1', 0, 4))) return 0;
      const big = head.toString('latin1', 0, 4) === 'FORM', st = await fd.stat(); let pos = 12; at = -1;
      for (let i = 0; i < 64 && pos + 8 <= st.size; i++) {
        const c = Buffer.alloc(8); await fd.read(c, 0, 8, pos);
        const id = c.toString('latin1', 0, 4).toLowerCase(), len = big ? c.readUInt32BE(4) : c.readUInt32LE(4);
        if (id === 'id3 ') { at = pos + 8; break; }
        pos += 8 + len + (len & 1);
      }
      if (at < 0) return 0;
    }
    const h = Buffer.alloc(10); await fd.read(h, 0, 10, at);
    if (h.toString('latin1', 0, 3) !== 'ID3') return 0;
    const ver = h[3], size = ((h[6] & 0x7f) << 21) | ((h[7] & 0x7f) << 14) | ((h[8] & 0x7f) << 7) | (h[9] & 0x7f);
    if (ver < 3 || size > (8 << 20)) return 0;
    const body = Buffer.alloc(size); await fd.read(body, 0, size, at + 10);
    let p = (h[5] & 0x40) ? 4 + (ver === 4 ? ((body[0] & 0x7f) << 21 | (body[1] & 0x7f) << 14 | (body[2] & 0x7f) << 7 | (body[3] & 0x7f)) - 4 : body.readUInt32BE(0)) : 0;
    while (p + 10 <= body.length) {
      const id = body.toString('latin1', p, p + 4);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const len = ver === 4 ? ((body[p + 4] & 0x7f) << 21) | ((body[p + 5] & 0x7f) << 14) | ((body[p + 6] & 0x7f) << 7) | (body[p + 7] & 0x7f) : body.readUInt32BE(p + 4);
      if (id === 'POPM') { const f = body.subarray(p + 10, p + 10 + len); const z = f.indexOf(0); return z >= 0 && z + 1 < f.length ? popmStars(f[z + 1]) : 0; }
      p += 10 + len;
    }
    return 0;
  } finally { await fd.close(); }
}

// ---------------------------------------------------------------------------------------------
// Cover art
// ---------------------------------------------------------------------------------------------
// Embedded picture -> Buffer (jpeg/png as stored), optionally scaled to `size` px wide as JPEG.
// At most 3 cover jobs at a time, so scrolling through a huge album list cannot spawn hundreds of ffmpeg processes.
let coverActive = 0;
const coverWaiters = [];
async function limited(fn) {
  if (coverActive >= 3) await new Promise((r) => coverWaiters.push(r));
  coverActive++;
  try { return await fn(); } finally { coverActive--; const w = coverWaiters.shift(); if (w) w(); }
}

function extractEmbeddedCover(file, size) { return limited(() => extractEmbeddedCoverNow(file, size)); }
function scaleImageFile(file, size) { return limited(() => scaleImageFileNow(file, size)); }
// Runs ffmpeg with an image on stdin (a picture that was already read from a file by tags.js: no second look at the audio file) and collects stdout.
function pipeImage(buf, args, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const p = lowPriority(spawn(FFMPEG, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }));
    const chunks = []; let done = false;
    const finish = (v) => { if (done) return; done = true; clearTimeout(t); resolve(v); };
    const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) { /* gone */ } finish(null); }, timeoutMs);
    p.stdout.on('data', (d) => chunks.push(d));
    p.stdin.on('error', () => {});
    p.on('error', () => finish(null));
    p.on('close', () => { const b = Buffer.concat(chunks); finish(b.length > 100 ? b : null); });
    p.stdin.end(buf);
  });
}
/** A JPEG of the picture `buf` that is `size` px wide (null when ffmpeg cannot read it). */
function scaleImageBuffer(buf, size) {
  return pipeImage(buf, ['-v', 'error', '-i', 'pipe:0', '-vf', `scale=${size}:-2:flags=lanczos`, '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1']);
}
// ---------------------------------------------------------------------------------------------
// The blurred cover behind the window and behind the fullscreen lyrics (made once per cover and kept on disk, see covers.js).
//   The cover is shrunk to a small square, blurred there (cheap, and a blur is just as smooth on a small picture), made more colourful, darkened and scaled up
//   again (a smooth enlargement of an already blurred picture shows no blocks), then a little noise hides the banding that dark gradients show in 8 bits.
//   The brightness is applied BEFORE the noise and a final clip keeps every channel at or below `bright` (the contrast guarantees of the colour engine are computed from that).
// ---------------------------------------------------------------------------------------------
const BACKDROP_SIGMA = { window: [9, 16, 26], full: [4, 7, 12] };           // blur strength at the small working size: soft / medium / strong
function backdropFilter({ mode = 'window', amount = 1, sat = 1.5, bright = 0.55, small = false } = {}) {
  const full = mode === 'full';
  const base = full ? 480 : 320, out = small ? (full ? 640 : 480) : (full ? 1536 : 1024);
  const sigma = BACKDROP_SIGMA[full ? 'full' : 'window'][Math.max(0, Math.min(2, amount | 0))];
  const b = Math.max(0.15, Math.min(1, bright)), cap = Math.max(1, Math.min(255, Math.floor(255 * b) - 6));       // 6 levels of room for the JPEG's own rounding
  const lut = (e) => `lutrgb=r=${e}:g=${e}:b=${e}`;
  return [
    `scale=${base}:${base}:force_original_aspect_ratio=increase:flags=area`, `crop=${base}:${base}`, `gblur=sigma=${sigma}:steps=3`,
    `hue=s=${Math.max(0.5, Math.min(2, sat))}`, 'format=rgb24', lut(`val*${b}`),
    `scale=${out}:${out}:flags=bicubic`, 'noise=alls=2:allf=u', lut(`clip(val\\,0\\,${cap})`), 'format=yuvj420p',
  ].join(',');
}
/** src = { buf } or { file }. Returns the JPEG (Buffer) or null. */
function renderBackdrop(src, opts) {
  const vf = backdropFilter(opts), tail = ['-vf', vf, '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1'];
  if (src.buf) return pipeImage(src.buf, ['-v', 'error', '-i', 'pipe:0', ...tail], 30000);
  return new Promise((resolve) => {
    const p = lowPriority(spawn(FFMPEG, ['-v', 'error', '-nostdin', '-i', src.file, ...tail], { windowsHide: true }));
    const chunks = []; p.stdout.on('data', (d) => chunks.push(d)); p.on('error', () => resolve(null));
    p.on('close', () => { const b = Buffer.concat(chunks); resolve(b.length > 100 ? b : null); });
    setTimeout(() => { try { p.kill('SIGKILL'); } catch (_) { /* gone */ } }, 30000).unref();
  });
}

function extractEmbeddedCoverNow(file, size) {
  return new Promise((resolve) => {
    const args = ['-v', 'error', '-nostdin', '-i', file, '-an', '-map', '0:v:0'];
    if (size) args.push('-vf', `scale=${size}:-2`, '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg');
    else args.push('-frames:v', '1', '-c', 'copy', '-f', 'image2pipe');
    args.push('pipe:1');
    const p = lowPriority(spawn(FFMPEG, args, { windowsHide: true }));
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('error', () => resolve(null));
    p.on('close', () => {
      const b = Buffer.concat(chunks);
      resolve(b.length > 100 ? b : null);
    });
    setTimeout(() => { try { p.kill(); } catch (_) { /* ignore */ } }, 20000).unref();
  });
}

function scaleImageFileNow(file, size) {
  return new Promise((resolve) => {
    const p = lowPriority(spawn(FFMPEG, ['-v', 'error', '-nostdin', '-i', file, '-vf', `scale=${size}:-2`, '-frames:v', '1', '-q:v', '3', '-f', 'mjpeg', 'pipe:1'], { windowsHide: true }));
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('error', () => resolve(null));
    p.on('close', () => { const b = Buffer.concat(chunks); resolve(b.length > 100 ? b : null); });
  });
}

const COVER_NAMES = ['cover', 'folder', 'front', 'album', 'albumart', 'albumartsmall', 'artwork', 'thumb'];
const dirCache = new Map(); // dir -> {t, file}
async function findFolderCover(dir) {
  const hit = dirCache.get(dir);
  if (hit && Date.now() - hit.t < 30000) return hit.file;
  let found = null;
  try {
    const ents = await fs.promises.readdir(dir);
    const imgs = ents.filter(isImageFile);
    for (const n of COVER_NAMES) {
      const m = imgs.find((f) => path.parse(f).name.toLowerCase() === n);
      if (m) { found = path.join(dir, m); break; }
    }
    if (!found && imgs.length) found = path.join(dir, imgs.sort()[0]);
  } catch (_) { /* ignore */ }
  dirCache.set(dir, { t: Date.now(), file: found });
  return found;
}

// ---------------------------------------------------------------------------------------------
// Decoding to PCM for formats the browser can't play (virtual WAV, see server/index.js)
// ---------------------------------------------------------------------------------------------
// maxRate: the phone stream caps the rate (96 kHz: what every phone browser decodes), the window takes up to 192 kHz
function transcodePlan(track, { maxRate = 192000 } = {}) {
  const isDsd = (track.codecName || '').startsWith('dsd_');
  let rate = track.sampleRate;
  if (isDsd) rate = 176400;
  else if (rate > 192000) rate = rate % 44100 === 0 ? 176400 : 192000;
  if (!rate) rate = 44100;
  if (rate > maxRate) rate = rate % 44100 === 0 ? (maxRate >= 88200 ? 88200 : 44100) : (maxRate >= 96000 ? 96000 : 48000);
  const ch = Math.min(track.channels || 2, 2);
  const bits = !isDsd && track.bits > 0 && track.bits <= 16 ? 16 : 24;
  const frames = Math.max(1, Math.round(track.duration * rate));
  return { rate, ch, bits, frames, blockAlign: ch * (bits / 8), dataBytes: frames * ch * (bits / 8) };
}

function wavHeader(plan) {
  const b = Buffer.alloc(44);
  b.write('RIFF', 0); b.writeUInt32LE(36 + plan.dataBytes, 4); b.write('WAVE', 8);
  b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(plan.ch, 22);
  b.writeUInt32LE(plan.rate, 24); b.writeUInt32LE(plan.rate * plan.blockAlign, 28);
  b.writeUInt16LE(plan.blockAlign, 32); b.writeUInt16LE(plan.bits, 34);
  b.write('data', 36); b.writeUInt32LE(plan.dataBytes, 40);
  return b;
}

// Starts ffmpeg decoding `file` from `startSec` to raw little-endian PCM on stdout.
function spawnPcm(file, plan, startSec, cue) {
  const args = ['-v', 'error', '-nostdin'];
  const ss = ((cue && cue.start) || 0) + (startSec || 0);
  if (ss > 0) args.push('-ss', ss.toFixed(6));
  args.push('-i', file);
  if (cue && cue.end != null) args.push('-t', Math.max(0.001, cue.end - ss).toFixed(6));
  args.push('-vn', '-map', '0:a:0', '-ac', String(plan.ch), '-ar', String(plan.rate),
    '-f', plan.bits === 16 ? 's16le' : 's24le', 'pipe:1');
  return spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

// The phone on a slow network (Stream mode): a constant-bitrate MP3, so every byte offset is an exact time (bytes / (kbps * 125)) and the
// phone can seek it with ordinary Range requests, like a file (see serveMp3 in index.js). Needs ffmpeg's LAME encoder (the BtbN and Gyan builds have it).
let encoders = null;
async function hasEncoder(name) {
  if (!encoders) encoders = execFileP(FFMPEG, ['-hide_banner', '-encoders'], { timeout: 15000 }).then((r) => r.stdout || '', () => '');
  return new RegExp(`\\s${name}\\s`).test(await encoders);
}
function mp3Rate(track) { const r = track.sampleRate || 44100; return r % 48000 === 0 || r === 32000 ? 48000 : 44100; }
function spawnMp3(file, kbps, rate, startSec, cue) {
  const args = ['-v', 'error', '-nostdin'];
  const ss = ((cue && cue.start) || 0) + (startSec || 0);
  if (ss > 0) args.push('-ss', ss.toFixed(6));
  args.push('-i', file);
  if (cue && cue.end != null) args.push('-t', Math.max(0.001, cue.end - ss).toFixed(6));
  args.push('-vn', '-map', '0:a:0', '-ac', '2', '-ar', String(rate), '-c:a', 'libmp3lame', '-b:a', kbps + 'k', '-write_xing', '0', '-id3v2_version', '0', '-f', 'mp3', 'pipe:1');
  return spawn(FFMPEG, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
}

// Measures ReplayGain (track gain + peak) with ffmpeg's replaygain filter. Returns {gain, peak} or null.
async function scanReplayGain(track) {
  const run = async (pre) => {
    const { stderr } = await execFileP(FFMPEG, ['-hide_banner', '-nostats', '-v', 'info', '-i', track.path, '-vn', '-af', pre + 'replaygain', '-f', 'null', '-'], { timeout: 600000, low: true }).catch((e) => ({ stderr: e.stderr || '' }));
    const g = /track_gain = ([+-]?\d+(?:\.\d+)?) dB/.exec(stderr), p = /track_peak = (\d+(?:\.\d+)?)/.exec(stderr);
    return g && p ? { gain: parseFloat(g[1]), peak: parseFloat(p[1]) } : null;
  };
  const dsd = track.codecName && track.codecName.startsWith('dsd_');
  return (dsd ? null : await run('')) || (await run('aresample=48000,'));
}

async function binariesOk() {
  try {
    await execFileP(FFMPEG, ['-version'], { timeout: 10000 });
    await execFileP(FFPROBE, ['-version'], { timeout: 10000 });
    return true;
  } catch (_) { return false; }
}

module.exports = {
  ratingOf, popmRating,
  bitrateAt,
  lowPriority, FFMPEG, FFPROBE, AUDIO_EXT, MIME, isAudioFile, isCueFile, isImageFile, trackId, hasEncoder, mp3Rate, spawnMp3,
  probeRaw, normalizeProbe, probeTrack, scanReplayGain, extractEmbeddedCover, extractEmbeddedCoverNow, scaleImageFile, scaleImageFileNow, scaleImageBuffer, renderBackdrop, backdropFilter, findFolderCover,
  transcodePlan, wavHeader, spawnPcm, binariesOk,
};
