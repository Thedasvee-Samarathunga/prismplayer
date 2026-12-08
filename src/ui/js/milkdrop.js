// Milkdrop visualiser: Butterchurn (the WebGL port of Winamp's Milkdrop, MIT licence, src/ui/vendor/butterchurn) with its 100 standard presets.
// It is one of the visualisers a panel can show (right-click a panel > Milkdrop), and the panel can go fullscreen.
// The audio comes from the same analysers the other visualisers use (browser output and the exclusive / shared native output alike), so Butterchurn
// gets no audio node of its own (it is created without an audio context and fed sample frames each time it draws).
// It is the most expensive visualiser by far: it is off at the "Light" quality level, renders at 1x resolution at "Balanced", up to 1.5x at "Smooth".
// Nothing here runs at import time: the scripts are loaded the first time a panel shows Milkdrop (so they cost nothing otherwise, and node tests can import vizlib).

export const MD_CYCLES = [0, 15, 30, 60, 120];                      // automatic preset change: off or every N seconds
let loading = null;
function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script'); s.src = src; s.async = true;
    s.onload = () => resolve(); s.onerror = () => reject(new Error('could not load ' + src));
    document.head.appendChild(s);
  });
}
/** loads Butterchurn and its presets once: { bc, presets: {name: preset}, names: [sorted] } */
export function loadButterchurn() {
  if (!loading) {
    loading = loadScript('/vendor/butterchurn/butterchurn.min.js')
      .then(() => loadScript('/vendor/butterchurn/butterchurnPresets.min.js'))
      .then(() => {
        const bc = window.butterchurn && (window.butterchurn.default || window.butterchurn);
        const pk = window.butterchurnPresets && (window.butterchurnPresets.default || window.butterchurnPresets);
        if (!bc || !bc.createVisualizer || !pk) throw new Error('Butterchurn did not load');
        const presets = pk.getPresets();
        return { bc, presets, names: Object.keys(presets).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })) };
      });
    loading.catch(() => { loading = null; });
  }
  return loading;
}
/** WebGL 2 is what Butterchurn needs */
export function webgl2Ok() {
  try { const c = document.createElement('canvas'); return !!(c.getContext('webgl2')); } catch (_) { return false; }
}
/** n float samples (-1..1) -> 1024 bytes centred on 128 (what Milkdrop analyses); the newest samples are used */
export function toBytes(src, out) {
  if (!src || !src.length) { out.fill(128); return out; }
  const n = src.length, N = out.length, from = n > N ? n - N : 0, step = n >= N ? 1 : n / N;
  for (let i = 0; i < N; i++) {
    const v = src[n >= N ? from + i : Math.min(n - 1, Math.floor(i * step))];
    const b = Math.round(128 + Math.max(-1, Math.min(1, v || 0)) * 127);
    out[i] = b;
  }
  return out;
}

// one shared state: which preset, and the automatic change (kept in S.layout.milkdrop by viz.js)
export const MD = { names: [], current: '', cycle: 30, listeners: new Set() };

/** the visualiser instance for one panel (vizlib: { id: 'milkdrop', create: milkdrop }) */
export function milkdrop() {
  const st = { el: null, canvas: null, viz: null, failed: '', ready: false, w: 0, h: 0, shown: '', lastChange: 0, ratio: 1, lib: null,
    tb: new Uint8Array(1024), tl: new Uint8Array(1024), tr: new Uint8Array(1024), t0: 0 };
  const inst = {
    gl: true,
    get preset() { return st.shown; },
    mount(panelEl) {
      st.el = panelEl;
      const cv = document.createElement('canvas'); cv.className = 'vz-gl';
      panelEl.appendChild(cv); st.canvas = cv;
      if (!webgl2Ok()) { st.failed = 'Milkdrop needs WebGL 2, which this graphics driver does not offer.'; return; }
      loadButterchurn().then((lib) => {
        if (!st.canvas) return;
        st.lib = lib; MD.names = lib.names;
        st.viz = lib.bc.createVisualizer(null, cv, { width: Math.max(1, st.w || 300), height: Math.max(1, st.h || 150), pixelRatio: 1, textureRatio: 1 });
        st.ready = true;
        inst.show(MD.current && lib.presets[MD.current] ? MD.current : lib.names[Math.floor(Math.random() * lib.names.length)], 0);
      }).catch((e) => { st.failed = 'Milkdrop could not start: ' + e.message; });
    },
    unmount() {
      if (st.canvas) {
        try { const gl = st.canvas.getContext('webgl2'); const lose = gl && gl.getExtension('WEBGL_lose_context'); if (lose) lose.loseContext(); } catch (_) { /* ignore */ }
        st.canvas.remove();
      }
      st.canvas = null; st.viz = null; st.ready = false;
    },
    /** load a preset by name (blend seconds) */
    show(name, blend = 2.7) {
      if (!st.ready || !st.lib || !st.lib.presets[name]) return false;
      try { st.viz.loadPreset(st.lib.presets[name], blend); } catch (e) { console.warn('[milkdrop] preset failed', name, e); return false; }
      st.shown = name; MD.current = name; st.lastChange = performance.now();
      for (const fn of MD.listeners) fn(name);
      return true;
    },
    step(d) {
      const n = MD.names; if (!n.length) return;
      const i = n.indexOf(st.shown);
      inst.show(n[((i < 0 ? 0 : i) + d + n.length) % n.length]);
    },
    random() {
      const n = MD.names; if (n.length < 2) return;
      let k; do { k = n[Math.floor(Math.random() * n.length)]; } while (k === st.shown);
      inst.show(k);
    },
    draw(c, f) {
      const msg = (text) => {
        if (st.canvas) st.canvas.style.visibility = 'hidden';
        c.clearRect(0, 0, f.w, f.h);
        c.fillStyle = f.t ? `rgb(${Math.round(f.t.dim.r * 255)},${Math.round(f.t.dim.g * 255)},${Math.round(f.t.dim.b * 255)})` : '#999';
        c.font = `${600} ${12 * f.dpr}px Montserrat, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
        const words = text.split(' '), lines = []; let line = '';
        const width = (x) => { try { const m = c.measureText(x); return m && m.width >= 0 ? m.width : x.length * 7 * f.dpr; } catch (_) { return x.length * 7 * f.dpr; } };
        for (const w of words) { const t = line ? line + ' ' + w : w; if (width(t) > f.w * 0.9 && line) { lines.push(line); line = w; } else line = t; }
        lines.push(line);
        lines.forEach((l, i) => c.fillText(l, f.w / 2, f.h / 2 + (i - (lines.length - 1) / 2) * 16 * f.dpr));
      };
      if (st.failed) return msg(st.failed);
      if (f.perf === 'light') return msg('Milkdrop is off at the Light visualiser quality (Settings › Appearance).');
      if (!st.ready) return msg('Loading Milkdrop…');
      // size: the panel's CSS size times a capped ratio (the 2D canvas is sized by viz.js with the quality's own ratio)
      const ratio = f.perf === 'smooth' ? Math.min(1.5, window.devicePixelRatio || 1) : 1;
      const cssW = f.w / f.dpr, cssH = f.h / f.dpr;
      const w = Math.max(1, Math.round(cssW * ratio)), h = Math.max(1, Math.round(cssH * ratio));
      if (w !== st.w || h !== st.h) { st.w = w; st.h = h; st.canvas.width = w; st.canvas.height = h; st.viz.setRendererSize(w, h); }
      if (st.canvas.style.visibility) { st.canvas.style.visibility = ''; c.clearRect(0, 0, f.w, f.h); }
      if (f.fresh) c.clearRect(0, 0, f.w, f.h);
      const live = f.live && f.L && f.R;
      toBytes(live ? f.L : null, st.tl); toBytes(live ? f.R : null, st.tr);
      for (let i = 0; i < 1024; i++) st.tb[i] = (st.tl[i] + st.tr[i]) >> 1;
      try { st.viz.render({ audioLevels: { timeByteArray: st.tb, timeByteArrayL: st.tl, timeByteArrayR: st.tr }, elapsedTime: Math.min(0.1, (f.dt || 33) / 1000) }); }
      catch (e) { st.failed = 'Milkdrop stopped: ' + e.message; return undefined; }
      if (MD.cycle && f.live && performance.now() - st.lastChange > MD.cycle * 1000) inst.random();
      return undefined;
    },
  };
  return inst;
}
