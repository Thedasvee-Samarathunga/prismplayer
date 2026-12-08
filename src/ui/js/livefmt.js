// Live format readout in the status bar: the source as it really is (with the bit rate measured around the play position for compressed files)
// and the signal path to the output: bit-perfect, or what changes the samples on the way (resampling, volume, EQ, ReplayGain, mixing, DSD conversion).
// signalPath() / liveTech() are in signal.js (pure, unit-tested).
import { api } from './api.js';
import { S, on } from './state.js';
import { engine } from './player.js';
import { P } from './playback.js';
import { replayGainFor } from './rg.js';
import { signalPath, liveTech } from './signal.js';

export function initLiveFormat() {
  const $ = (id) => document.getElementById(id);
  let timer = 0, kbps = null, busy = false;
  const out = () => {
    const t = P.cur ? P.cur.track : null, el = $('st-out');
    if (!el) return;
    const info = engine.info(), o = S.settings.output || {};
    const sp = signalPath({ track: t, out: info, mode: info.kind === 'web' ? 'web' : o.mode, volume: S.volume, muted: S.muted, eqOn: !!(S.settings.eq && S.settings.eq.enabled),
      rgGain: t ? replayGainFor(t, S.settings).gain : 1, crossfade: !!(S.settings.dj && S.settings.dj.on && Number(S.settings.dj.crossfade) > 0) });
    el.textContent = t ? `${info.label} · ${sp.short}` : info.label;
    el.title = t ? ['Signal path:', ...(sp.notes.length ? sp.notes : ['Nothing changes the samples: they reach the device as they are decoded.'])].join('\n') : '';
    el.classList.toggle('bitperfect', !!(t && sp.bitPerfect));
  };
  const tech = () => { const t = P.cur ? P.cur.track : null; const el = $('st-tech'); if (el) { el.textContent = liveTech(t, kbps); el.title = kbps != null ? 'The bit rate is measured around the play position.' : ''; } };
  async function poll() {
    timer = 0;
    const t = P.cur ? P.cur.track : null;
    if (!t || P.state !== 'playing' || S.windowHidden || document.hidden || !t.bitrate || /^(pcm_|dsd_)/.test(t.codecName || '') || t.sacd) return;
    if (!busy) {
      busy = true;
      try { const r = await api.get(`/api/live/bitrate?id=${encodeURIComponent(t.id)}&t=${(engine.position || 0).toFixed(1)}`); if (P.cur && P.cur.track.id === t.id) { kbps = r.kbps; tech(); } } catch (_) { /* ignore */ }
      busy = false;
    }
    timer = setTimeout(poll, 2000);
  }
  const kick = () => { clearTimeout(timer); timer = setTimeout(poll, 600); };
  on('nowplaying', () => { kbps = null; tech(); out(); kick(); });
  on('playstate', () => { out(); kick(); });
  for (const ev of ['engine:device', 'output-fallback', 'settings', 'volume']) on(ev, out);
  on('engine:seeked', kick);
  out(); tech();
}
