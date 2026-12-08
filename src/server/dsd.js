'use strict';
// DSD files read directly (no ffmpeg): for DSD over PCM (DoP), where the DSD bits must reach the DAC unchanged.
//
//   DSF  (Sony): "DSD " + "fmt " + "data" chunks, little-endian. The audio is in blocks of 4096 bytes per channel (L block, R block, L block, ...),
//                and the bits are stored least significant bit first (bits per sample = 1) or most significant first (8).
//   DFF  (DSDIFF, Philips): big-endian chunks FRM8 > PROP (FS, CHNL, CMPR) > DSD; the audio is interleaved one byte per channel, most significant
//                bit first. A DST-compressed file ("DST " chunk) cannot be sent as DoP (it would have to be decoded first): those stay PCM.
//
// DoP v1.1: every PCM frame (at DSD rate / 16) carries 16 DSD bits per channel, older bits first, under a marker byte 0x05 / 0xFA that alternates per frame.
// Values are written as exact 24-bit integers in float32 (int / 2^23), which is what the native helper turns back into bytes.
const fs = require('fs');

const REV = new Uint8Array(256);                          // bit order reversal (DSF "LSB first" -> MSB first)
for (let i = 0; i < 256; i++) { let r = 0; for (let b = 0; b < 8; b++) if (i & (1 << b)) r |= 1 << (7 - b); REV[i] = r; }
const POP = new Uint8Array(256);
for (let i = 0; i < 256; i++) { let c = 0; for (let b = 0; b < 8; b++) if (i & (1 << b)) c++; POP[i] = c; }

async function readAt(fd, pos, len) {
  const b = Buffer.alloc(len);
  const { bytesRead } = await fd.read(b, 0, len, pos);
  return b.subarray(0, bytesRead);
}

/** DSF header -> { kind: 'dsf', rate, channels, block, dataStart, perChannelBytes, lsbFirst } */
async function parseDsf(fd) {
  const h = await readAt(fd, 0, 28 + 52 + 12);
  if (h.length < 92 || h.toString('latin1', 0, 4) !== 'DSD ' || h.toString('latin1', 28, 32) !== 'fmt ') throw new Error('not a DSF file');
  const fmtSize = Number(h.readBigUInt64LE(32));
  const fmt = 28;
  const formatId = h.readUInt32LE(fmt + 16), channels = h.readUInt32LE(fmt + 24), rate = h.readUInt32LE(fmt + 28), bits = h.readUInt32LE(fmt + 32);
  const samples = Number(h.readBigUInt64LE(fmt + 36)), block = h.readUInt32LE(fmt + 44);
  if (formatId !== 0) throw new Error('unknown DSF format');
  const dataAt = 28 + fmtSize;
  const d = await readAt(fd, dataAt, 12);
  if (d.toString('latin1', 0, 4) !== 'data') throw new Error('DSF data chunk not found');
  return { kind: 'dsf', rate, channels, block: block || 4096, dataStart: dataAt + 12, perChannelBytes: Math.floor(samples / 8), lsbFirst: bits !== 8 };
}

/** DFF header -> { kind: 'dff', rate, channels, dataStart, perChannelBytes, dst } */
async function parseDff(fd, size) {
  const h = await readAt(fd, 0, 16);
  if (h.length < 16 || h.toString('latin1', 0, 4) !== 'FRM8' || h.toString('latin1', 12, 16) !== 'DSD ') throw new Error('not a DSDIFF file');
  let pos = 16, rate = 0, channels = 0, dst = false, dataStart = 0, dataBytes = 0;
  const end = Math.min(size, 16 + Number(h.readBigUInt64BE(4)) - 4);
  while (pos + 12 <= end) {
    const c = await readAt(fd, pos, 12);
    const id = c.toString('latin1', 0, 4), len = Number(c.readBigUInt64BE(4));
    if (id === 'PROP') {
      const p = await readAt(fd, pos + 12, Math.min(len, 1 << 16));
      let q = 4;                                                         // "SND "
      while (q + 12 <= p.length) {
        const sid = p.toString('latin1', q, q + 4), sl = Number(p.readBigUInt64BE(q + 4)), body = q + 12;
        if (sid === 'FS  ') rate = p.readUInt32BE(body);
        else if (sid === 'CHNL') channels = p.readUInt16BE(body);
        else if (sid === 'CMPR') dst = p.toString('latin1', body, body + 4) !== 'DSD ';
        q = body + sl + (sl & 1);
      }
    } else if (id === 'DSD ') { dataStart = pos + 12; dataBytes = len; }
    else if (id === 'DST ') { dst = true; dataStart = pos + 12; dataBytes = len; }
    if (dataStart) break;
    pos += 12 + len + (len & 1);
  }
  if (!rate || !channels || !dataStart) throw new Error('DSDIFF file without sound data');
  return { kind: 'dff', rate, channels, dataStart, perChannelBytes: Math.floor(dataBytes / channels), dst };
}

/** What a DSD file is: { ok, rate (bits per second per channel), channels, reason } (ok = it can be played as DoP) */
async function dsdInfo(file) {
  const fd = await fs.promises.open(file, 'r');
  try {
    const st = await fd.stat();
    const magic = (await readAt(fd, 0, 4)).toString('latin1');
    const info = magic === 'DSD ' ? await parseDsf(fd) : magic === 'FRM8' ? await parseDff(fd, st.size) : null;
    if (!info) return { ok: false, reason: 'not a DSF / DFF file' };
    if (info.dst) return Object.assign(info, { ok: false, reason: 'DST compressed (decoded to PCM instead)' });
    if (info.channels !== 2) return Object.assign(info, { ok: false, reason: `${info.channels} channels (DoP is stereo only)` });
    if (info.rate % 2822400 !== 0) return Object.assign(info, { ok: false, reason: 'unusual DSD rate' });
    return Object.assign(info, { ok: true });
  } finally { await fd.close(); }
}

/** The PCM frame rate that carries a DSD stream as DoP (DSD64 -> 176400, DSD128 -> 352800, DSD256 -> 705600) */
const dopRate = (dsdRate) => dsdRate / 16;

/** two MSB-first DSD bytes per channel (L1 L2 R1 R2) + marker -> one stereo float32 frame (exact 24-bit values) into out at offset o */
function packFrame(out, o, l1, l2, r1, r2, mark) {
  const m = mark ? 0xFA : 0x05;
  let a = (m << 16) | (l1 << 8) | l2, b = (m << 16) | (r1 << 8) | r2;
  if (a & 0x800000) a -= 0x1000000;
  if (b & 0x800000) b -= 0x1000000;
  out.writeFloatLE(a / 8388608, o); out.writeFloatLE(b / 8388608, o + 4);
}
/** a DoP float32 frame -> a rough PCM level (-1..1) from the bit density of its 16 DSD bits (for the visualisers only) */
function dopLevel(f) {
  const v = Math.round(f * 8388608) & 0xFFFF;
  return (POP[v >> 8] + POP[v & 255] - 8) / 8;
}

/**
 * Reads a DSD file and yields DoP frames: float32 stereo buffers, the same shape as the ffmpeg Decoder of feeder.js (chunks(), frames, kill(), exited,
 * firstAt, t0, stderr), so the feeder can use either. startSec / endSec (cue tracks) are honoured to the 16-bit DoP word.
 */
class DopDecoder {
  constructor(track, startSec, { info = null } = {}) {
    this.track = track; this.startSec = startSec || 0; this.info = info;
    this.frames = 0; this.stderr = ''; this.t0 = Date.now(); this.firstAt = 0; this.killed = false;
    this.rate = info ? dopRate(info.rate) : 0;
    let done; this.exited = new Promise((r) => { done = r; }); this._done = done;
  }
  kill() { this.killed = true; }
  async *chunks() {
    let fd = null, code = 0;
    try {
      fd = await fs.promises.open(this.track.path, 'r');
      const st = await fd.stat();
      const info = this.info || (this.track.path.toLowerCase().endsWith('.dsf') ? await parseDsf(fd) : await parseDff(fd, st.size));
      if (info.dst || info.channels !== 2) throw new Error('this file cannot be sent as DoP');
      this.rate = dopRate(info.rate);
      const t = this.track;
      const from = (t.cueStart > 0 ? t.cueStart : 0) + this.startSec;
      const to = t.cueEnd != null ? t.cueEnd : Infinity;
      const bytesPerSec = info.rate / 8;                              // per channel
      let pos = Math.floor((from * bytesPerSec) / 2) * 2;             // DSD byte index per channel, on a DoP word (2 bytes)
      const endPos = Math.min(info.perChannelBytes, Number.isFinite(to) ? Math.floor((to * bytesPerSec) / 2) * 2 : info.perChannelBytes);
      const CH = 8192;                                                 // DSD bytes per channel per read (= 4096 DoP frames)
      let mark = 0;
      while (pos < endPos && !this.killed) {
        const n = Math.min(CH, endPos - pos) & ~1;
        if (n <= 0) break;
        const L = Buffer.alloc(n), R = Buffer.alloc(n);
        if (info.kind === 'dsf') {
          // blocks: [L block][R block] per group; read what this range touches
          let got = 0;
          while (got < n) {
            const p = pos + got, blk = Math.floor(p / info.block), inBlk = p % info.block, take = Math.min(n - got, info.block - inBlk);
            const base = info.dataStart + blk * info.block * 2;
            const lb = await readAt(fd, base + inBlk, take), rb = await readAt(fd, base + info.block + inBlk, take);
            lb.copy(L, got); rb.copy(R, got);
            got += take;
          }
          if (info.lsbFirst) for (let i = 0; i < n; i++) { L[i] = REV[L[i]]; R[i] = REV[R[i]]; }
        } else {
          const raw = await readAt(fd, info.dataStart + pos * 2, n * 2);
          for (let i = 0; i < n; i++) { L[i] = raw[i * 2] || 0; R[i] = raw[i * 2 + 1] || 0; }
        }
        const frames = n / 2, out = Buffer.allocUnsafe(frames * 8);
        for (let f = 0; f < frames; f++) { packFrame(out, f * 8, L[f * 2], L[f * 2 + 1], R[f * 2], R[f * 2 + 1], mark); mark ^= 1; }
        if (!this.firstAt) this.firstAt = Date.now();
        this.frames += frames;
        pos += n;
        yield out;
      }
    } catch (e) { this.stderr = e.message; code = 1; }
    finally { if (fd) await fd.close().catch(() => {}); this._done(code); }
  }
}

module.exports = { dsdInfo, parseDsf, parseDff, DopDecoder, dopRate, packFrame, dopLevel, REV };
