'use strict';
// SACD disc images (.iso): the tracks of the stereo and / or multichannel area, read straight from the image. Zero dependencies.
//
// The layout (Scarlet Book; 2048-byte sectors, big-endian):
//   sector 510  Master TOC "SACDMTOC": where the areas are (area 1 = 2 channels at byte 64, area 2 = multichannel at byte 72)
//   sector 511  Master text "SACDText": album title / artist at byte 16 / 18, disc title / artist at 32 / 34 (offsets into that sector)
//   area TOC    "TWOCHTOC" / "MULCHTOC": DSD rate (byte 20), frame format (low 4 bits of byte 21: 0 = DST, 2 / 3 = plain DSD), channels (32),
//               track count (69), first / last audio sector (72 / 76), track text (sector offset at 128); then, in the next sectors of the TOC,
//               "SACDTRL1" (start sector + length of each track) and "SACDTRL2" (start time + length of each track, 4 bytes each: min sec frame flags)
//   audio       each sector: 1 header byte (packets: bits 5-7, frame starts: bits 2-4, DST: bit 0), 2 bytes per packet (bit 15 = a frame starts here,
//               bits 11-13 = type, 2 = audio; bits 0-10 = length), 3 bytes per frame start (its time: min sec frame; 4 with DST), then the packets.
//               A frame is 1/75 s. Plain DSD frames are interleaved bytes (L R L R ...), most significant bit first, exactly like a DSDIFF file.
//
// Playing a track: its frames are wrapped into a DSDIFF stream ("DSD " or "DST " chunk) that ffmpeg reads from a pipe and decodes (DST included).
const fs = require('fs');
const path = require('path');

const SECTOR = 2048;
const FPS = 75;
const tc = (m, s, f) => (m * 60 + s) * FPS + f;

async function readSector(fd, lsn, n = 1) {
  const b = Buffer.alloc(SECTOR * n);
  const { bytesRead } = await fd.read(b, 0, b.length, lsn * SECTOR);
  return b.subarray(0, bytesRead);
}
const decoders = new Map();
function decodeText(buf, charset) {
  const enc = { 1: 'latin1', 2: 'latin1', 3: 'shift_jis', 4: 'euc-kr', 5: 'gbk', 6: 'big5', 7: 'latin1' }[charset] || 'utf-8';
  try {
    if (enc === 'latin1') return buf.toString('latin1');
    let d = decoders.get(enc); if (!d) { d = new TextDecoder(enc); decoders.set(enc, d); }
    return d.decode(buf);
  } catch (_) { return buf.toString('latin1'); }
}
function cstr(buf, at, charset) {
  if (!at || at >= buf.length) return '';
  let e = at; while (e < buf.length && buf[e] !== 0) e++;
  return decodeText(buf.subarray(at, e), charset).replace(/\s+/g, ' ').trim();
}

/** Reads the TOCs of an image. Throws when it is not an SACD. -> { album, artist, year, areas: [{ kind, channels, rate, dst, startLsn, endLsn, tracks: [...] }] } */
async function readIso(file) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const m = await readSector(fd, 510);
    if (m.length < SECTOR || m.toString('latin1', 0, 8) !== 'SACDMTOC') throw new Error('not an SACD image');
    const out = { album: '', artist: '', discTitle: '', discArtist: '', year: m.readUInt16BE(120) || 0, areas: [] };
    const txt = await readSector(fd, 511);
    if (txt.toString('latin1', 0, 8) === 'SACDText') {
      const cs = m[138] || 2;                                           // the first locale's character set (locales start at byte 136 of the master TOC: 2 bytes language, 1 byte character set, 1 reserved)
      out.album = cstr(txt, txt.readUInt16BE(16), cs); out.artist = cstr(txt, txt.readUInt16BE(18), cs);
      out.discTitle = cstr(txt, txt.readUInt16BE(32), cs); out.discArtist = cstr(txt, txt.readUInt16BE(34), cs);
    }
    for (const [kind, at, sizeAt] of [['stereo', 64, 84], ['multichannel', 72, 86]]) {
      const lsn = m.readUInt32BE(at), size = m.readUInt16BE(sizeAt) || 1;
      if (!lsn) continue;
      try { const a = await readArea(fd, lsn, size, kind); if (a && a.tracks.length) out.areas.push(a); } catch (_) { /* a broken area: the other one may still be fine */ }
    }
    if (!out.areas.length) throw new Error('no audio area in this SACD image');
    return out;
  } finally { await fd.close(); }
}

async function readArea(fd, lsn, size, kind) {
  const buf = await readSector(fd, lsn, Math.min(size, 64));
  const id = buf.toString('latin1', 0, 8);
  if (id !== 'TWOCHTOC' && id !== 'MULCHTOC') return null;
  const sf = buf[20], ff = buf[21] & 0x0F;
  const a = {
    kind, channels: buf[32], rate: (sf === 4 ? 64 : sf === 8 ? 128 : 64) * 44100, frameFormat: ff, dst: ff === 0,
    trackOffset: buf[68], trackCount: buf[69], startLsn: buf.readUInt32BE(72), endLsn: buf.readUInt32BE(76), tracks: [],
  };
  const charset = buf[88 + 2] || 2;
  const ttxtSector = buf.readUInt16BE(128);
  let trl1 = null, trl2 = null;
  for (let s = 1; s * SECTOR < buf.length; s++) {
    const sid = buf.toString('latin1', s * SECTOR, s * SECTOR + 8);
    if (sid === 'SACDTRL1') trl1 = s * SECTOR; else if (sid === 'SACDTRL2') trl2 = s * SECTOR;
  }
  if (trl2 == null) return null;
  const texts = [];
  if (ttxtSector && ttxtSector * SECTOR < buf.length && buf.toString('latin1', ttxtSector * SECTOR, ttxtSector * SECTOR + 8) === 'SACDTTxt') {
    const base = ttxtSector * SECTOR;
    for (let i = 0; i < a.trackCount; i++) {
      const pos = buf.readUInt16BE(base + 8 + 2 * i), item = { title: '', performer: '', songwriter: '', composer: '', arranger: '' };
      if (pos) {
        let p = base + pos; const n = buf[p]; p += 4;
        for (let k = 0; k < n && p < buf.length; k++) {
          const type = buf[p]; p += 2;
          let e = p; while (e < buf.length && buf[e] !== 0) e++;
          const s = decodeText(buf.subarray(p, e), charset).replace(/\s+/g, ' ').trim();
          const key = { 1: 'title', 2: 'performer', 3: 'songwriter', 4: 'composer', 5: 'arranger' }[type];
          if (key && s && !item[key]) item[key] = s;
          p = e; while (p < buf.length && buf[p] === 0) p++;
        }
      }
      texts.push(item);
    }
  }
  for (let i = 0; i < a.trackCount && i < 255; i++) {
    const st = trl2 + 8 + i * 4, du = trl2 + 8 + 255 * 4 + i * 4;
    const start = tc(buf[st], buf[st + 1], buf[st + 2]), frames = tc(buf[du], buf[du + 1], buf[du + 2]);
    a.tracks.push(Object.assign({ n: i + 1, startFrame: start, frames, startLsn: trl1 != null ? buf.readUInt32BE(trl1 + 8 + 4 * i) : 0, lengthLsn: trl1 != null ? buf.readUInt32BE(trl1 + 1028 + 4 * i) : 0 }, texts[i] || {}));
  }
  return a;
}

/**
 * The audio frames of an area from frame `from` (inclusive) to `to` (exclusive): yields { tc, data } in order.
 * startLsn: where to start reading (a little before the first wanted frame; frames are found by their time codes).
 */
async function* readFrames(fd, area, from, to, startLsn) {
  let lsn = Math.max(area.startLsn, startLsn | 0);
  const pending = [];                    // time codes of frames that start in the sector being read
  let cur = null;                        // { tc, parts: [] }
  const BATCH = 32;
  while (lsn <= area.endLsn) {
    const buf = await readSector(fd, lsn, Math.min(BATCH, area.endLsn - lsn + 1));
    if (!buf.length) break;
    for (let o = 0; o + SECTOR <= buf.length; o += SECTOR) {
      const h = buf[o], dst = h & 1, nFrames = (h >> 2) & 7, nPackets = (h >> 5) & 7;
      let p = o + 1;
      const packets = [];
      for (let k = 0; k < nPackets; k++) { const v = buf.readUInt16BE(p); p += 2; packets.push({ start: !!(v & 0x8000), type: (v >> 11) & 7, len: v & 0x7FF }); }
      for (let k = 0; k < nFrames; k++) { pending.push(tc(buf[p], buf[p + 1], buf[p + 2])); p += dst ? 4 : 3; }
      for (const pk of packets) {
        const data = buf.subarray(p, p + pk.len); p += pk.len;
        if (pk.type !== 2) continue;                                       // supplementary data, padding
        if (pk.start) {
          if (cur) { if (cur.tc >= from) yield { tc: cur.tc, data: Buffer.concat(cur.parts) }; }
          const t = pending.length ? pending.shift() : (cur ? cur.tc + 1 : -1);
          if (t >= to) return;
          cur = { tc: t, parts: [] };
        }
        if (cur) cur.parts.push(Buffer.from(data));
      }
      pending.length = 0;
    }
    lsn += buf.length / SECTOR;
  }
  if (cur && cur.tc >= from && cur.tc < to) yield { tc: cur.tc, data: Buffer.concat(cur.parts) };
}

const CHANNEL_IDS = { 1: ['C   '], 2: ['SLFT', 'SRGT'], 3: ['MLFT', 'MRGT', 'C   '], 4: ['MLFT', 'MRGT', 'LS  ', 'RS  '], 5: ['MLFT', 'MRGT', 'C   ', 'LS  ', 'RS  '], 6: ['MLFT', 'MRGT', 'C   ', 'LFE ', 'LS  ', 'RS  '] };
function chunk(id, body, size = null) {
  const h = Buffer.alloc(12); h.write(id, 0, 'latin1'); h.writeBigUInt64BE(BigInt(size == null ? body.length : size), 4);
  return Buffer.concat([h, body, size == null && body.length & 1 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
/** the start of a DSDIFF stream for `frames` frames of this area (the DSD size is exact; a DST stream says "until the end") */
function dffHeader(area, frames) {
  const ids = CHANNEL_IDS[area.channels] || Array.from({ length: area.channels }, (_, i) => 'C' + String(i).padStart(3, '0'));
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
  const name = area.dst ? 'DST Encoded' : 'not compressed';
  const cmprBody = Buffer.concat([Buffer.from(area.dst ? 'DST ' : 'DSD ', 'latin1'), Buffer.from([name.length]), Buffer.from(name, 'latin1')]);
  const prop = chunk('PROP', Buffer.concat([Buffer.from('SND ', 'latin1'), chunk('FS  ', u32(area.rate)),
    chunk('CHNL', Buffer.concat([Buffer.from([0, area.channels]), Buffer.from(ids.join(''), 'latin1')])), chunk('CMPR', cmprBody)]));
  const ver = chunk('FVER', Buffer.from([1, 5, 0, 0]));
  const HUGE = 0x7FFFFFFFFFFFn >> 0n;
  let soundHead;
  if (area.dst) {
    const frte = chunk('FRTE', Buffer.concat([u32(frames), Buffer.from([0, FPS])]));
    soundHead = Buffer.concat([chunk('DST ', Buffer.alloc(0), Number(HUGE)).subarray(0, 12), frte]);
  } else {
    const bytes = frames * (area.rate / 8 / FPS) * area.channels;
    soundHead = chunk('DSD ', Buffer.alloc(0), bytes).subarray(0, 12);
  }
  const body = Buffer.concat([Buffer.from('DSD ', 'latin1'), ver, prop, soundHead]);
  const total = area.dst ? Number(HUGE) : body.length + frames * (area.rate / 8 / FPS) * area.channels;
  const h = Buffer.alloc(12); h.write('FRM8', 0, 'latin1'); h.writeBigUInt64BE(BigInt(total), 4);
  return Buffer.concat([h, body]);
}

// ---- playing a track
// ffmpeg's DSDIFF reader looks at the whole file first and then seeks back, so it cannot read from a pipe. Plain DSD therefore goes to ffmpeg as a
// DSF stream (its reader streams), made on the fly; DST (only readable as DSDIFF) is written to a temporary .dff file first.
const DSF_BLOCK = 4096;
const DSF_CHANNEL_TYPE = { 1: 1, 2: 2, 3: 3, 4: 4, 5: 6, 6: 7 };        // DSF channel types: mono, stereo, 3ch, quad, (4ch = 5), 5ch = 6, 5.1 = 7
const REV = new Uint8Array(256);
for (let i = 0; i < 256; i++) { let r = 0; for (let b = 0; b < 8; b++) if (i & (1 << b)) r |= 1 << (7 - b); REV[i] = r; }

function dsfHeader(channels, rate, perChannelBytes) {
  const blocks = Math.ceil(perChannelBytes / DSF_BLOCK), dataLen = blocks * DSF_BLOCK * channels;
  const h = Buffer.alloc(28 + 52 + 12);
  h.write('DSD ', 0, 'latin1'); h.writeBigUInt64LE(28n, 4); h.writeBigUInt64LE(BigInt(h.length + dataLen), 12); h.writeBigUInt64LE(0n, 20);
  h.write('fmt ', 28, 'latin1'); h.writeBigUInt64LE(52n, 32); h.writeUInt32LE(1, 40); h.writeUInt32LE(0, 44);
  h.writeUInt32LE(DSF_CHANNEL_TYPE[channels] || 2, 48); h.writeUInt32LE(channels, 52); h.writeUInt32LE(rate, 56); h.writeUInt32LE(1, 60);
  h.writeBigUInt64LE(BigInt(perChannelBytes) * 8n, 64); h.writeUInt32LE(DSF_BLOCK, 72);
  h.write('data', 80, 'latin1'); h.writeBigUInt64LE(BigInt(12 + dataLen), 84);
  return h;
}

/** where a track (from startSec) begins: { iso, area, t, first, end, skip, lsn } */
async function locate(track, startSec) {
  const s = track.sacd;
  const iso = await readIso(s.iso);                                  // the TOC is small (and cached by the OS): read again rather than trusted from the library
  const area = iso.areas.find((x) => x.kind === s.area);
  if (!area) throw new Error('the SACD area is gone');
  const t = area.tracks[s.index];
  if (!t) throw new Error('the SACD track is gone');
  const want = Math.max(0, startSec || 0) * FPS, first = t.startFrame + Math.floor(want), end = t.startFrame + t.frames;
  let lsn = Math.max(area.startLsn, (t.startLsn || area.startLsn) - 16);       // a little early: the frame the track starts with may begin in an earlier sector
  if (want > 0 && t.lengthLsn && t.frames) lsn += Math.max(0, Math.floor((t.lengthLsn * Math.floor(want)) / t.frames) - 64);
  return { area, t, first, end: Math.max(first, end), skip: (want - Math.floor(want)) / FPS, lsn };
}

/**
 * A plain-DSD SACD track (track.sacd = { iso, area, index, ... }) from `startSec`, as a DSF stream (Buffers). info.skip = seconds the decoder has to drop
 * at the start (the part of the first 1/75 s frame before startSec). Frames missing from a damaged image are replaced by DSD silence, so the timing holds.
 */
async function* dsfStream(track, startSec = 0, info = {}) {
  const { area, first, end, skip, lsn } = await locate(track, startSec);
  if (area.dst) throw new Error('a DST area is not plain DSD');
  info.skip = skip;
  const nc = area.channels, bpc = area.rate / 8 / FPS, frames = end - first;
  yield dsfHeader(nc, area.rate, frames * bpc);
  const bufs = Array.from({ length: nc }, () => Buffer.alloc(DSF_BLOCK));
  let fill = 0;
  const block = function* () { const out = Buffer.alloc(DSF_BLOCK * nc); for (let c = 0; c < nc; c++) for (let i = 0; i < DSF_BLOCK; i++) out[c * DSF_BLOCK + i] = REV[bufs[c][i]]; yield out; };
  const put = function* (data) {             // interleaved MSB-first bytes -> per-channel LSB-first blocks of 4096
    const n = data.length / nc;
    for (let i = 0; i < n; i++) {
      for (let c = 0; c < nc; c++) bufs[c][fill] = data[i * nc + c];
      if (++fill === DSF_BLOCK) { yield* block(); fill = 0; }
    }
  };
  const fd = await fs.promises.open(track.sacd.iso, 'r');
  let expect = first;
  const silence = Buffer.alloc(bpc * nc, 0x69);
  try {
    for await (const f of readFrames(fd, area, first, end, lsn)) {
      while (expect < f.tc) { yield* put(silence); expect++; }
      yield* put(f.data.length === bpc * nc ? f.data : Buffer.concat([f.data, silence]).subarray(0, bpc * nc));
      expect = f.tc + 1;
    }
    while (expect < end) { yield* put(silence); expect++; }
    if (fill) { for (let c = 0; c < nc; c++) bufs[c].fill(0x69, fill); yield* block(); }
  } finally { await fd.close(); }
}

/** A DST SACD track from `startSec` written to a DSDIFF file in `dir` (DST needs ffmpeg's DSDIFF reader, which needs a file). -> { file, skip } */
async function writeDstFile(track, startSec, dir) {
  const { area, first, end, skip, lsn } = await locate(track, startSec);
  if (!area.dst) throw new Error('not a DST area');
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, `sacd-${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.dff`);
  const out = await fs.promises.open(file, 'w');
  const fd = await fs.promises.open(track.sacd.iso, 'r');
  try {
    const head = dffHeader(area, end - first);
    let pos = head.length, chunks = [];
    await out.write(head, 0, head.length, 0);
    let pend = 0;
    for await (const f of readFrames(fd, area, first, end, lsn)) {
      const h = Buffer.alloc(12); h.write('DSTF', 0, 'latin1'); h.writeBigUInt64BE(BigInt(f.data.length), 4);
      chunks.push(h, f.data); if (f.data.length & 1) chunks.push(Buffer.alloc(1));
      pend += 12 + f.data.length + (f.data.length & 1);
      if (pend > 1 << 20) { const b = Buffer.concat(chunks); await out.write(b, 0, b.length, pos); pos += b.length; chunks = []; pend = 0; }
    }
    if (chunks.length) { const b = Buffer.concat(chunks); await out.write(b, 0, b.length, pos); pos += b.length; }
    // now the sizes are known: FRM8 = everything after its 12-byte header; "DST " = everything after its header
    const fix = Buffer.alloc(8); fix.writeBigUInt64BE(BigInt(pos - 12)); await out.write(fix, 0, 8, 4);
    const at = head.lastIndexOf(Buffer.from('DST ', 'latin1'));                       // the sound chunk (the CMPR chunk's 'DST ' comes earlier)
    const fix2 = Buffer.alloc(8); fix2.writeBigUInt64BE(BigInt(pos - (at + 12))); await out.write(fix2, 0, 8, at + 4);
  } catch (e) { await out.close().catch(() => {}); await fs.promises.unlink(file).catch(() => {}); throw e; }
  finally { await fd.close().catch(() => {}); }
  await out.close();
  return { file, skip };
}

/** the library records of an image: one per track of the chosen area(s). `which`: stereo | multichannel | both */
function trackRecords(file, iso, stat, which = 'stereo', idOf) {
  let areas = iso.areas;
  if (which === 'stereo') { const st = areas.find((a) => a.kind === 'stereo'); areas = st ? [st] : areas.slice(0, 1); }
  else if (which === 'multichannel') { const mc = areas.find((a) => a.kind === 'multichannel'); areas = mc ? [mc] : areas.slice(0, 1); }
  const out = [];
  for (const a of areas) {
    const label = `${a.dst ? 'DST' : 'DSD'}${Math.round(a.rate / 44100)}`;
    a.tracks.forEach((t, i) => {
      const both = areas.length > 1;
      out.push({
        id: idOf(`${file}#sacd-${a.kind}-${i + 1}`), path: file, sacd: { iso: file, area: a.kind, index: i, startFrame: t.startFrame, frames: t.frames, startLsn: t.startLsn, lengthLsn: t.lengthLsn },
        title: (t.title || `Track ${String(i + 1).padStart(2, '0')}`) + (both && a.kind === 'multichannel' ? ' (multichannel)' : ''), hasTitle: !!t.title,
        artist: t.performer || iso.artist || iso.discArtist || '', albumArtist: iso.artist || iso.discArtist || '', album: iso.album || iso.discTitle || '',
        year: iso.year || 0, genre: '', composer: t.composer || t.songwriter || '', comment: '', track: i + 1, trackTotal: a.tracks.length, disc: 0, discTotal: 0,
        duration: t.frames / FPS, codecName: a.dst ? 'dst' : 'dsd_msbf', codec: label, lossless: true, bitrate: Math.round((a.rate * a.channels) / 1000),
        sampleRate: a.rate, bits: 1, channels: a.channels, channelText: a.channels === 2 ? 'stereo' : a.channels === 6 ? '5.1' : a.channels + ' ch',
        hasCover: false, native: false, rgTrack: null, rgAlbum: null, rgTrackPeak: null, rgAlbumPeak: null, size: stat.size, mtime: Math.floor(stat.mtimeMs), cueText: '',
      });
    });
  }
  return out;
}

module.exports = { readIso, readFrames, dsfStream, writeDstFile, trackRecords, dffHeader, dsfHeader, SECTOR, FPS };
