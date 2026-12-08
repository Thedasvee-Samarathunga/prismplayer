// Playlist columns (right-click the column header): which columns, in which order, how wide. Pure: no DOM (plview.js draws them). Unit-tested.
// The # and Title columns are always there; Title takes the room that is left. Every other column has a width in px (drag the header's edge).
import { fmtTime, fmtDate, fmtSize, displayArtist } from './fmt.js';

const pad2 = (n) => String(n).padStart(2, '0');
const day = (ms) => { if (!ms) return ''; const d = new Date(ms); return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`; };
const rate = (t) => (!t.sampleRate ? '' : t.codecName && (t.codecName.startsWith('dsd') || t.codecName === 'dst') ? `${(t.sampleRate / 1e6).toFixed(1)} MHz` : `${t.sampleRate % 1000 ? (t.sampleRate / 1000).toFixed(1) : t.sampleRate / 1000} kHz`);
const stars = (n) => (n > 0 ? '★'.repeat(Math.min(5, n)) + '☆'.repeat(5 - Math.min(5, n)) : '');
const base = (p) => String(p || '').split(/[\\/]/).pop();

/**
 * id, label, w (default px), min px, align, text(t, ctx) for a row, sort(t, ctx) value. ctx.stats(id) -> { plays, first, last, src }.
 * group: how the column chooser groups them.
 */
export const COLUMNS = [
  { id: 'num', label: '#', w: 44, fixed: true, group: 'Basic', sort: 'order' },
  { id: 'title', label: 'Title', w: 0, flex: true, fixed: true, group: 'Basic', sort: (t) => (t.title || '').toLowerCase() },
  { id: 'artist', label: 'Artist', w: 170, group: 'Basic', text: (t) => displayArtist(t), sort: (t) => displayArtist(t).toLowerCase() },
  { id: 'album', label: 'Album', w: 220, group: 'Basic', text: (t) => t.album || '', sort: (t) => (t.album || '').toLowerCase() },
  { id: 'albumArtist', label: 'Album artist', w: 160, group: 'Basic', text: (t) => t.albumArtist || '', sort: (t) => (t.albumArtist || t.artist || '').toLowerCase() },
  { id: 'trackNo', label: 'Track', w: 52, align: 'right', group: 'Basic', text: (t) => (t.track ? (t.disc ? `${t.disc}.` : '') + pad2(t.track) : ''), sort: (t) => (t.disc || 0) * 1000 + (t.track || 0) },
  { id: 'year', label: 'Year', w: 56, align: 'right', group: 'Basic', text: (t) => (t.year ? String(t.year) : ''), sort: (t) => t.year || 0 },
  { id: 'genre', label: 'Genre', w: 120, group: 'Basic', text: (t) => t.genre || '', sort: (t) => (t.genre || '').toLowerCase() },
  { id: 'composer', label: 'Composer', w: 150, group: 'Basic', text: (t) => t.composer || '', sort: (t) => (t.composer || '').toLowerCase() },
  { id: 'time', label: 'Time', w: 56, align: 'right', group: 'Basic', text: (t) => (t.duration ? fmtTime(t.duration) : ''), sort: (t) => t.duration || 0 },
  { id: 'rating', label: 'Rating', w: 86, group: 'Basic', text: (t) => stars(t.rating), sort: (t) => t.rating || 0 },
  { id: 'plays', label: 'Plays', w: 56, align: 'right', group: 'Listening', text: (t, c) => { const s = c.stats(t.id); return s && s.plays ? String(s.plays) : ''; }, sort: (t, c) => (c.stats(t.id) || {}).plays || 0 },
  { id: 'first', label: 'First played', w: 96, group: 'Listening', text: (t, c) => day((c.stats(t.id) || {}).first), sort: (t, c) => (c.stats(t.id) || {}).first || 0 },
  { id: 'last', label: 'Last played', w: 96, group: 'Listening', text: (t, c) => day((c.stats(t.id) || {}).last), sort: (t, c) => (c.stats(t.id) || {}).last || 0 },
  { id: 'added', label: 'Added', w: 96, group: 'Listening', text: (t) => day(t.added), sort: (t) => t.added || 0 },
  { id: 'codec', label: 'Codec', w: 84, group: 'Technical', text: (t) => t.codec || '', sort: (t) => t.codec || '' },
  { id: 'bitrate', label: 'Bit rate', w: 80, align: 'right', group: 'Technical', text: (t) => (t.bitrate ? `${t.bitrate} kbps` : ''), sort: (t) => t.bitrate || 0 },
  { id: 'rate', label: 'Sample rate', w: 84, align: 'right', group: 'Technical', text: rate, sort: (t) => t.sampleRate || 0 },
  { id: 'bits', label: 'Bits', w: 48, align: 'right', group: 'Technical', text: (t) => (t.bits ? String(t.bits) : ''), sort: (t) => t.bits || 0 },
  { id: 'channels', label: 'Channels', w: 72, group: 'Technical', text: (t) => t.channelText || '', sort: (t) => t.channels || 0 },
  { id: 'rg', label: 'ReplayGain', w: 84, align: 'right', group: 'Technical', text: (t) => (t.rgTrack != null ? `${t.rgTrack > 0 ? '+' : ''}${Number(t.rgTrack).toFixed(1)} dB` : ''), sort: (t) => (t.rgTrack != null ? t.rgTrack : -99) },
  { id: 'size', label: 'Size', w: 76, align: 'right', group: 'Technical', text: (t) => (t.size && !t.cue && !t.sacd ? fmtSize(t.size) : ''), sort: (t) => t.size || 0 },
  { id: 'file', label: 'File name', w: 220, group: 'Technical', text: (t) => base(t.path), sort: (t) => base(t.path).toLowerCase() },
  { id: 'path', label: 'Folder', w: 260, group: 'Technical', text: (t) => String(t.path || '').replace(/[\\/][^\\/]*$/, ''), sort: (t) => String(t.path || '').toLowerCase() },
];
export const colById = (id) => COLUMNS.find((c) => c.id === id) || null;
export const DEFAULT_COLS = [{ id: 'num' }, { id: 'title' }, { id: 'album', w: 220 }, { id: 'time', w: 56 }];
export const MIN_W = 36, MAX_W = 900;
const clampW = (w, d) => { const n = Math.round(Number(w)); return Number.isFinite(n) && n > 0 ? Math.max(MIN_W, Math.min(MAX_W, n)) : d; };

/** a saved list -> a valid one: known ids once each, # first and Title present, widths in range */
export function normalizeCols(list) {
  const out = [], seen = new Set();
  for (const c of Array.isArray(list) ? list : []) {
    const def = c && colById(c.id); if (!def || seen.has(def.id)) continue;
    seen.add(def.id); out.push(def.flex ? { id: def.id } : { id: def.id, w: clampW(c.w, def.w) });
  }
  if (!out.length) return DEFAULT_COLS.map((c) => Object.assign({}, c));
  if (!seen.has('title')) out.splice(Math.min(1, out.length), 0, { id: 'title' });
  const ni = out.findIndex((c) => c.id === 'num'); if (ni > 0) out.unshift(out.splice(ni, 1)[0]); else if (ni < 0) out.unshift({ id: 'num', w: 44 });
  return out;
}
/** show / hide a column (fixed ones stay); a new one goes before Time when Time is there, else at the end */
export function toggleCol(list, id) {
  const def = colById(id); if (!def || def.fixed) return normalizeCols(list);
  const cur = normalizeCols(list);
  const i = cur.findIndex((c) => c.id === id);
  if (i >= 0) cur.splice(i, 1);
  else { const ti = cur.findIndex((c) => c.id === 'time'); cur.splice(ti >= 0 ? ti : cur.length, 0, { id, w: def.w }); }
  return cur;
}
/** move a column to another place (by id); # stays first */
export function moveCol(list, id, beforeId) {
  const cur = normalizeCols(list);
  const i = cur.findIndex((c) => c.id === id);
  if (i < 0 || id === 'num' || beforeId === 'num') return cur;
  const [c] = cur.splice(i, 1);
  const j = beforeId ? cur.findIndex((x) => x.id === beforeId) : -1;
  cur.splice(j >= 0 ? j : cur.length, 0, c);
  return cur;
}
export function resizeCol(list, id, w) { return normalizeCols(list).map((c) => (c.id === id && colById(id) && !colById(id).flex ? { id, w: clampW(w, c.w) } : c)); }
/** the Title column shows "title  artist" unless an Artist column is shown */
export const titleShowsArtist = (list) => !normalizeCols(list).some((c) => c.id === 'artist');
/** a function (t) -> sortable value for a column, or the name of a built-in sort ('order') */
export function sortKeyOf(id, ctx) { const d = colById(id); if (!d) return null; return typeof d.sort === 'function' ? (t) => d.sort(t, ctx) : d.sort; }
export function cellText(id, t, ctx) { const d = colById(id); return d && d.text ? d.text(t, ctx) : ''; }
export { stars, fmtDate };
