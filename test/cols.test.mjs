// 2.2 playlist columns: normalising saved layouts, show / hide / move / resize, cell texts and sort keys.
import test from 'node:test';
import assert from 'node:assert';
import { COLUMNS, normalizeCols, toggleCol, moveCol, resizeCol, titleShowsArtist, sortKeyOf, cellText, DEFAULT_COLS } from '../src/ui/js/cols.js';

const ids = (l) => l.map((c) => c.id);
test('normalizeCols: defaults, unknown and duplicate ids dropped, # first, Title always there, widths limited', () => {
  assert.deepEqual(normalizeCols(null), DEFAULT_COLS);
  assert.deepEqual(ids(normalizeCols([{ id: 'album' }, { id: 'zzz' }, { id: 'album' }, { id: 'num' }])), ['num', 'album', 'title']);
  assert.deepEqual(normalizeCols([{ id: 'title' }, { id: 'genre', w: 5 }, { id: 'year', w: 99999 }, { id: 'codec', w: 'x' }]).map((c) => c.w), [44, undefined, 36, 900, 84]);
  assert.equal(new Set(COLUMNS.map((c) => c.id)).size, COLUMNS.length);
});
test('toggle / move / resize; # and Title cannot be hidden; new columns go before Time', () => {
  let l = toggleCol(DEFAULT_COLS, 'plays');
  assert.deepEqual(ids(l), ['num', 'title', 'album', 'plays', 'time']);
  assert.deepEqual(ids(toggleCol(l, 'title')), ids(l)); assert.deepEqual(ids(toggleCol(l, 'num')), ids(l));
  l = toggleCol(l, 'album'); assert.deepEqual(ids(l), ['num', 'title', 'plays', 'time']);
  l = moveCol(l, 'time', 'title'); assert.deepEqual(ids(l), ['num', 'time', 'title', 'plays']);
  assert.deepEqual(ids(moveCol(l, 'num', 'plays')), ids(l), '# stays first');
  l = moveCol(l, 'time', null); assert.deepEqual(ids(l), ['num', 'title', 'plays', 'time']);
  assert.equal(resizeCol(l, 'plays', 120).find((c) => c.id === 'plays').w, 120);
  assert.equal(resizeCol(l, 'title', 120).find((c) => c.id === 'title').w, undefined, 'Title takes the rest');
  assert.equal(titleShowsArtist(l), true); assert.equal(titleShowsArtist(toggleCol(l, 'artist')), false);
});
test('cell texts and sort keys (stats come from the context)', () => {
  const t = { id: 'a', title: 'Song', artist: 'Band', album: 'LP', year: 2020, track: 3, disc: 2, duration: 125, codec: 'FLAC', codecName: 'flac', bitrate: 900, sampleRate: 96000, bits: 24, channelText: 'stereo', rating: 4, rgTrack: -6.5, size: 3 * 1048576, path: '/m/Band/LP/03 Song.flac', added: Date.UTC(2024, 0, 2, 12) };
  const ctx = { stats: (id) => (id === 'a' ? { plays: 7, first: Date.UTC(2023, 4, 6, 12), last: Date.UTC(2024, 6, 8, 12) } : null) };
  const want = { artist: 'Band', trackNo: '2.03', year: '2020', time: '2:05', rating: '★★★★☆', plays: '7', first: '2023-05-06', codec: 'FLAC', bitrate: '900 kbps', rate: '96 kHz', bits: '24', rg: '-6.5 dB', file: '03 Song.flac', path: '/m/Band/LP' };
  for (const [k, v] of Object.entries(want)) assert.equal(cellText(k, t, ctx), v, k);
  assert.equal(cellText('rate', { sampleRate: 2822400, codecName: 'dsd_lsbf_planar' }, ctx), '2.8 MHz');
  assert.equal(cellText('rate', { sampleRate: 44100, codecName: 'mp3' }, ctx), '44.1 kHz');
  assert.equal(sortKeyOf('plays', ctx)(t), 7); assert.equal(sortKeyOf('num', ctx), 'order'); assert.equal(sortKeyOf('trackNo', ctx)(t), 2003);
});
