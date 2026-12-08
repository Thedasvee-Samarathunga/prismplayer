// 2.2 (UI side, pure): Milkdrop's audio conversion, the lyrics sync editor's helpers, the light look for bright covers.
import test from 'node:test';
import assert from 'node:assert';
import { toBytes, MD_CYCLES } from '../src/ui/js/milkdrop.js';
import { stampText, buildLrc, nudge } from '../src/ui/js/lyriclogic.js';
import { lookFor, paletteBrightness, buildTheme, checkTheme, BRIGHT_COVER } from '../src/ui/js/color.js';
import { VIZ, VIZ_IDS, DEFAULT_VIZ, sanitizeViz } from '../src/ui/js/vizlib.js';
import { nextUnused } from '../src/ui/js/vizlayout.js';

test('Milkdrop: float samples -> 1024 bytes around 128 (newest samples), silence and short input handled; it is never picked by itself', () => {
  const out = new Uint8Array(1024);
  assert.ok(toBytes(null, out).every((b) => b === 128));
  const src = new Float32Array(4096); src[4095] = 1; src[3072] = -1;
  toBytes(src, out); assert.deepEqual([out[1023], out[0]], [255, 1]);
  const short = new Float32Array(256).fill(0.5); toBytes(short, out); assert.ok(out.every((b) => b === 192));
  assert.equal(VIZ_IDS[VIZ_IDS.length - 1], 'milkdrop'); assert.ok(VIZ.find((v) => v.id === 'milkdrop').gl);
  assert.ok(!sanitizeViz([], 6).includes('milkdrop') && !DEFAULT_VIZ.includes('milkdrop'));
  assert.notEqual(nextUnused(['spectrum', 'led', 'mirror', 'area', 'radial', 'scope']), 'milkdrop');
  assert.deepEqual(MD_CYCLES, [0, 15, 30, 60, 120]);
});

test('sync editor: times as m:ss.cc, LRC of the timed rows only (sorted), timing nudges', () => {
  assert.equal(stampText(83.456), '1:23.46'); assert.equal(stampText(0), '0:00.00');
  assert.equal(buildLrc([{ t: 5.5, text: 'b' }, { t: null, text: 'skip' }, { t: 1.234, text: 'a' }, { t: 65, text: '' }]), '[00:01.23]a\n[00:05.50]b\n[01:05.00]\n');
  assert.equal(buildLrc([{ t: null, text: 'x' }]), '');
  assert.equal(nudge(0, 100), 100); assert.equal(nudge(100, -100), 0); assert.equal(nudge(599950, 500), 600000); assert.equal(nudge(2, 2), 0); assert.equal(nudge(4, 3), 10);
});

test('light look for bright covers: only bright palettes switch, only flat / glass have a light sibling, every contrast rule still holds', () => {
  const rnd = (() => { let x = 7; return () => { x = (x * 1103515245 + 12345) >>> 0; return x / 4294967296; }; })();
  let switched = 0;
  for (let i = 0; i < 600; i++) {
    const pal = Array.from({ length: 1 + Math.floor(rnd() * 4) }, () => ({ c: { r: rnd(), g: rnd(), b: rnd() }, w: 0.1 + rnd() }));
    for (const look of ['flat', 'glass']) {
      const l = lookFor(look, pal, true);
      assert.equal(l !== look, paletteBrightness(pal) >= BRIGHT_COVER);
      if (l !== look) switched++;
      for (const mode of ['standard', 'vivid']) assert.deepEqual(checkTheme(buildTheme(pal, { look: l, mode })), [], `${look}->${l} ${mode}`);
    }
  }
  assert.ok(switched > 20, 'some covers were bright: ' + switched);
  assert.equal(lookFor('pastel', [{ c: { r: 0, g: 0, b: 0 }, w: 1 }], true), 'pastel');
  assert.equal(lookFor('flat', [{ c: { r: 1, g: 1, b: 1 }, w: 1 }], false), 'flat');
});
