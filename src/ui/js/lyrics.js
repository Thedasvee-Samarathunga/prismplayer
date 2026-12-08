// Lyrics UI: the view (used on top of the cover and in fullscreen), the loader and the fullscreen mode.
// Lyrics are only fetched while a lyrics view is actually visible, so nothing is looked up (or sent anywhere) unless you use the feature.
import { api } from './api.js';
import { S, on, persist, emit } from './state.js';
import { P, toggle, next, prev, seekTo } from './playback.js';
import { engine } from './player.js';
import { fmtTime, escapeHtml, displayArtist } from './fmt.js';
import { ICON } from './icons.js';
import { indexAt, stateOf, sourceLabel, stampText, buildLrc, nudge } from './lyriclogic.js';
import { toast, modal } from './dialogs.js';
import { openMenu } from './menus.js';
import { loadBackdrop } from './backdrop.js';
import { styleOf } from './theme.js';

export const LY = { track: null, data: null, state: 'idle', error: '' };   // idle | loading | lines | none | instrumental | error
const views = new Set();
let token = 0, fsOpen = false, raf = 0, domFs = false;      // domFs: the browser really is in fullscreen because we asked it to

// ------------------------------------------------------------------------------------ the view
export class LyricsView {
  constructor(root, { onSeek = null, onRetry = null } = {}) {
    this.root = root; this.onSeek = onSeek; this.onRetry = onRetry;
    root.classList.add('ly');
    root.setAttribute('role', 'region'); root.setAttribute('aria-label', 'Lyrics');
    this.nodes = []; this.idx = -2; this.synced = false; this.holdUntil = 0;
    const hold = () => { this.holdUntil = performance.now() + 3500; };       // the user is scrolling: do not fight them
    root.addEventListener('wheel', hold, { passive: true });
    root.addEventListener('touchmove', hold, { passive: true });
    root.addEventListener('pointerdown', (e) => { if (e.target === root) hold(); });
    root.addEventListener('click', (e) => {
      const line = e.target.closest('.ly-line.timed');
      if (line && this.onSeek) this.onSeek(Number(line.dataset.t));
      if (e.target.closest('.ly-retry') && this.onRetry) this.onRetry();
    });
    this.inner = document.createElement('div');
    this.inner.className = 'ly-in';
    root.appendChild(this.inner);
    new ResizeObserver(() => { if (this.idx >= 0) this.center(this.idx, false); }).observe(root);
  }

  render(st) {
    const d = st.data;
    this.nodes = []; this.idx = -2; this.synced = false;
    const spacer = '<div class="ly-spacer" aria-hidden="true"></div>';
    if (st.state === 'idle' || st.state === 'loading') {
      this.inner.innerHTML = `<div class="ly-msg"><span>${st.state === 'loading' ? 'Looking for lyrics…' : ''}</span></div>`;
      return;
    }
    if (st.state === 'instrumental') { this.inner.innerHTML = `<div class="ly-msg"><b>Instrumental</b><span>${d && d.markedInstrumental ? 'You marked this song as an instrumental (right-click the cover to undo that).' : 'This song has no lyrics.'}</span></div>`; return; }
    if (st.state === 'error' || st.state === 'none') {
      const online = d ? d.onlineEnabled : true;
      const hint = st.state === 'error' ? escapeHtml(st.error || 'Could not load lyrics.')
        : d && d.skipped === 'song' ? 'Online search is off for this song (right-click the cover to switch it on again).'
          : d && d.skipped === 'genre' ? 'Online search is off for this genre (Settings › Lyrics).'
            : online ? 'Prism looked beside the song (.lrc), in its tags and on the lyrics sites that are switched on.'
              : 'Online lookup is off. Turn it on in Settings › Lyrics, or put a .lrc file next to the song.';
      const note = d && d.error ? `<span>${escapeHtml(d.error)}</span>` : '';
      this.inner.innerHTML = `<div class="ly-msg"><b>No lyrics found</b><span>${hint}</span>${note}${online && !(d && d.skipped) ? '<button class="btn ly-retry" type="button">Search again</button>' : ''}</div>`;
      return;
    }
    this.synced = !!d.synced;
    const rows = d.lines.map((l, i) => {
      const blank = !l.text;
      const cls = 'ly-line' + (blank ? ' gap' : '') + (this.synced ? ' timed' : ' plain');
      return `<div class="${cls}" data-i="${i}"${this.synced ? ` data-t="${l.t}"` : ''}>${blank ? '' : escapeHtml(l.text)}</div>`;
    });
    const src = sourceLabel(d) + (d.userOffset ? ` · timing ${d.userOffset > 0 ? '+' : '−'}${(Math.abs(d.userOffset) / 1000).toFixed(1)} s` : '');
    const note = d.error ? `<div class="ly-note">${escapeHtml(d.error)}</div>` : '';
    this.inner.innerHTML = `${spacer}${rows.join('')}<div class="ly-src">${src ? 'Lyrics: ' + escapeHtml(src) : ''}</div>${note}${spacer}`;
    this.nodes = Array.from(this.inner.querySelectorAll('.ly-line'));
    this.root.scrollTop = 0;
    this._fit();
  }

  _fit() { const h = Math.max(0, this.root.clientHeight / 2 - 18); this.inner.querySelectorAll('.ly-spacer').forEach((s) => { s.style.height = h + 'px'; }); }

  setIndex(i) {
    if (!this.synced || i === this.idx) return;
    const old = this.idx;
    this.idx = i;
    this.nodes.forEach((n, k) => { n.classList.toggle('cur', k === i); n.classList.toggle('past', k < i); });
    if (i >= 0 && performance.now() > this.holdUntil) this.center(i, old >= 0 && Math.abs(i - old) < 6);
  }

  center(i, smooth) {
    const n = this.nodes[i];
    if (!n || !this.root.clientHeight) return;
    this._fit();
    const top = n.offsetTop + n.offsetHeight / 2 - this.root.clientHeight / 2;
    this.root.scrollTo({ top: Math.max(0, top), behavior: smooth ? 'smooth' : 'auto' });
  }
}

// ------------------------------------------------------------------------------------ loading
function push() { for (const v of views) v.view.render(LY); kick(); }

export async function loadLyrics(track, refresh = false) {
  const my = ++token;
  LY.track = track; LY.data = null; LY.error = '';
  if (!track) { LY.state = 'idle'; push(); return; }
  LY.state = 'loading'; push();
  try {
    const d = await api.get(`/api/lyrics?id=${encodeURIComponent(track.id)}${refresh ? '&refresh=1' : ''}`);
    if (my !== token) return;
    LY.data = d; LY.state = stateOf(d);
  } catch (e) {
    if (my !== token) return;
    LY.state = 'error'; LY.error = e.message;
  }
  push();
}

const wanted = () => (S.layout.lyrics && !S.layout.hideSide) || fsOpen;
const coverVisible = () => S.layout.lyrics && !S.layout.hideSide;
function ensureLoaded() {
  const t = P.cur ? P.cur.track : null;
  if (!wanted()) return;
  if ((LY.track ? LY.track.id : null) !== (t ? t.id : null) || LY.state === 'idle') loadLyrics(t);
}

// ------------------------------------------------------------------------------------ the loop that follows playback
function kick() { if (!raf && (wanted())) raf = setTimeout(tick, 66); }       // about 15 updates a second is plenty for following a line of lyrics and a time display
function tick() {
  raf = 0;
  if (!wanted()) return;
  if (LY.state === 'lines' && LY.data && LY.data.synced) {
    const i = indexAt(LY.data.lines, engine.position);
    for (const v of views) v.view.setIndex(i);
  }
  if (fsOpen) {
    const d = P.cur ? (engine.duration || P.cur.track.duration || 0) : 0, pos = P.cur ? engine.position : 0;
    const text = `${fmtTime(pos)} / ${fmtTime(d)}`;
    if (fsEls.time.textContent !== text) fsEls.time.textContent = text;
    const w = (d ? Math.min(100, Math.round((pos / d) * 2000) / 20) : 0) + '%';
    if (fsEls.fill.style.width !== w) { fsEls.fill.style.width = w; fsEls.thumb.style.left = w; }
  }
  if (P.state === 'playing' || fsOpen) kick();
}
// ------------------------------------------------------------------------------------ lyrics added by hand (right-click the cover)
function manualDialog(track) {
  const have = LY.data && LY.data.manual && LY.track && LY.track.id === track.id ? LY.data.manualText || '' : '';
  const body = document.createElement('div');
  body.innerHTML = `<p class="note" style="margin:0 0 8px">Paste synced lyrics in LRC form, one line per row with its time in front, e.g. <b>[01:23.45] the words</b>. Lyrics without times work too, but then they do not follow the music.</p>
    <textarea id="ml-text" spellcheck="false" style="width:100%;height:280px;resize:vertical;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.5;background:var(--panel2);color:var(--fg);border:1px solid var(--border);border-radius:9px;padding:9px 11px;outline:none;user-select:text" placeholder="[00:12.30] First line&#10;[00:16.80] Second line"></textarea>
    <div style="display:flex;gap:8px;align-items:center;margin-top:8px"><button class="btn" id="ml-file" type="button">Load an .lrc / .txt file…</button><span class="note" id="ml-msg" style="margin:0"></span></div>
    <input type="file" id="ml-pick" accept=".lrc,.txt,text/plain" hidden>`;
  const ta = body.querySelector('#ml-text'), msg = body.querySelector('#ml-msg'), pick = body.querySelector('#ml-pick');
  ta.value = have;
  body.querySelector('#ml-file').addEventListener('click', () => pick.click());
  pick.addEventListener('change', async () => { const f = pick.files && pick.files[0]; if (!f) return; try { ta.value = await f.text(); msg.textContent = f.name + ' loaded. Press Save to keep it.'; } catch (e) { msg.textContent = 'Could not read that file.'; } });
  modal({
    title: `Lyrics for "${track.title}"`, body, width: '640px',
    buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: async () => {
      const text = ta.value;
      if (!text.trim()) { msg.textContent = 'Paste some lyrics first (or use Cancel).'; ta.focus(); return false; }
      try { await api.post('/api/lyrics/manual', { id: track.id, text }); } catch (e) { msg.textContent = e.message; return false; }
      toast('Lyrics saved.', { ms: 1800 }); loadLyrics(track);
    } }],
  });
  setTimeout(() => ta.focus(), 0);
}
async function removeManual(track) {
  try { await api.post('/api/lyrics/manual', { id: track.id, text: '' }); toast('Your lyrics were removed.', { ms: 1800 }); loadLyrics(track); } catch (e) { toast(e.message, { error: true }); }
}
// ------------------------------------------------------------------------------------ per song: timing, instrumental, online search, saving
const curData = (t) => (LY.data && LY.track && t && LY.track.id === t.id ? LY.data : null);
async function setPrefs(track, patch, msg) {
  try {
    const d = await api.post('/api/lyrics/prefs', Object.assign({ id: track.id }, patch));
    if (LY.track && LY.track.id === track.id) { LY.data = d; LY.state = stateOf(d); push(); }
    if (msg) toast(msg(d), { ms: 1600 });
  } catch (e) { toast(e.message, { error: true }); }
}
/** Lines earlier (+) or later (−) by `ms` for the playing song (hotkeys and the cover menu) */
export function shiftLyrics(ms) {
  const t = P.cur ? P.cur.track : null; if (!t) return;
  const now = (curData(t) && curData(t).userOffset) || 0, v = nudge(now, ms);
  setPrefs(t, { offset: v }, () => (v ? `Lyrics timing: ${v > 0 ? '+' : '−'}${(Math.abs(v) / 1000).toFixed(1)} s (${v > 0 ? 'earlier' : 'later'})` : 'Lyrics timing reset'));
}
async function saveLyricsTo(track, to) {
  try {
    const r = await api.post('/api/lyrics/save', { id: track.id, to });
    toast(r.saved.length ? (to === 'tag' ? 'Lyrics written into the song\'s tags.' : 'Saved as ' + r.lrcPath.split(/[\\/]/).pop() + ' next to the song.') : 'That file already has these lyrics.', { ms: 2600 });
    if (to === 'tag') emit('library-changed');
  } catch (e) { toast('Could not save the lyrics: ' + e.message, { error: true, ms: 5000 }); }
}
function coverMenu(e) {
  const t = P.cur ? P.cur.track : null;
  e.preventDefault();
  if (!t) return;
  const d = curData(t), pr = (d && d.prefs) || {};
  const mine = !!(d && d.manual);
  const has = !!(d && d.found && !d.instrumental && d.lines && d.lines.some((l) => l.text));
  const off = pr.offset || 0;
  openMenu([
    { label: mine ? 'Edit my lyrics…' : 'Add synced lyrics…', action: () => manualDialog(t) },
    { label: 'Sync the lyrics to the music…', disabled: !has, action: () => syncEditor(t) },
    ...(mine ? [{ label: 'Remove my lyrics', action: () => removeManual(t) }] : []),
    { sep: true },
    { label: `Timing${off ? ` (${off > 0 ? '+' : '−'}${(Math.abs(off) / 1000).toFixed(1)} s)` : ''}`, disabled: !(d && d.synced), submenu: [
      { label: 'Lines earlier by 0.5 s', action: () => shiftLyrics(500) },
      { label: 'Lines earlier by 0.1 s', action: () => shiftLyrics(100) },
      { label: 'Lines later by 0.1 s', action: () => shiftLyrics(-100) },
      { label: 'Lines later by 0.5 s', action: () => shiftLyrics(-500) },
      { sep: true },
      { label: 'Reset the timing', disabled: !off, action: () => setPrefs(t, { offset: 0 }, () => 'Lyrics timing reset') },
    ] },
    { label: 'Save lyrics', disabled: !has || !!t.cue, submenu: [
      { label: 'As an .lrc file next to the song', action: () => saveLyricsTo(t, 'lrc') },
      { label: 'Into the song\'s tags', action: () => saveLyricsTo(t, 'tag') },
      { label: 'Both', action: () => saveLyricsTo(t, 'both') },
    ] },
    { sep: true },
    { label: 'Instrumental (no lyrics)', checked: !!pr.instrumental, action: () => setPrefs(t, { instrumental: !pr.instrumental }, (x) => (x.prefs.instrumental ? 'Marked as an instrumental: no lyrics are looked for.' : 'No longer marked as an instrumental.')) },
    { label: 'Never search online for this song', checked: !!pr.noSearch, action: () => setPrefs(t, { noSearch: !pr.noSearch }, (x) => (x.prefs.noSearch ? 'This song is never looked up online.' : 'Online search is on again for this song.')) },
    { label: 'Search for lyrics again', disabled: !!(pr.instrumental || pr.noSearch), action: () => { if (!S.layout.lyrics && !fsOpen) setLyricsOn(true); loadLyrics(t, true); } },
  ], e.clientX, e.clientY);
}

// ------------------------------------------------------------------------------------ the sync editor: play the song and tap Enter on each line
function syncEditor(track) {
  const d = curData(track); if (!d) return;
  const rows = d.lines.filter((l, i, a) => l.text || (i > 0 && a[i - 1].text)).map((l) => ({ t: d.synced ? l.t : null, text: l.text || '' }));
  let sel = rows.findIndex((r) => r.t == null); if (sel < 0) sel = 0;
  const body = document.createElement('div');
  body.innerHTML = `<p class="note" style="margin:0 0 8px">Play the song and press <b>Enter</b> the moment each highlighted line starts: it gets that time and the next line is picked.
    <b>↑ ↓</b> pick a line · <b>[ ]</b> move its time by 0.1 s · <b>Backspace</b> clear it · <b>P</b> play / pause · <b>←</b> back 3 s · click a time to hear from there.</p>
    <div class="sy-bar"><button class="btn" id="sy-play" type="button">Play / pause</button><button class="btn" id="sy-back" type="button">← 3 s</button><span class="sy-now" id="sy-now">0:00.00</span><span class="grow"></span><button class="btn" id="sy-clear" type="button">Clear all times</button></div>
    <div class="sy-list" id="sy-list" tabindex="0"></div>`;
  const list = body.querySelector('#sy-list'), now = body.querySelector('#sy-now');
  const draw = () => {
    list.innerHTML = rows.map((r, i) => `<div class="sy-row${i === sel ? ' sel' : ''}${r.text ? '' : ' gap'}" data-i="${i}"><button type="button" class="sy-t" data-i="${i}" tabindex="-1">${r.t == null ? '--:--.--' : stampText(r.t)}</button><span>${r.text ? escapeHtml(r.text) : '<i>(pause)</i>'}</span></div>`).join('');
    const n = list.querySelector('.sy-row.sel'); if (n) n.scrollIntoView({ block: 'nearest' });
  };
  const pos = () => engine.position || 0;
  list.addEventListener('click', (e) => {
    const b = e.target.closest('.sy-t'); if (b) { const r = rows[+b.dataset.i]; if (r.t != null) seekTo(Math.max(0, r.t - 1)); }
    const row = e.target.closest('.sy-row'); if (row) { sel = +row.dataset.i; draw(); }
  });
  const keys = (e) => {
    if (!document.body.contains(list)) { document.removeEventListener('keydown', keys, true); return; }
    if (e.target && (e.target.tagName === 'BUTTON' && e.key === 'Enter' && e.target.closest('.modal-foot'))) return;
    let used = true;
    if (e.key === 'Enter') { rows[sel].t = Math.round(pos() * 100) / 100; if (sel < rows.length - 1) sel++; }
    else if (e.key === 'ArrowDown') sel = Math.min(rows.length - 1, sel + 1);
    else if (e.key === 'ArrowUp') sel = Math.max(0, sel - 1);
    else if (e.key === '[' || e.key === ']') { if (rows[sel].t != null) rows[sel].t = Math.max(0, Math.round((rows[sel].t + (e.key === ']' ? 0.1 : -0.1)) * 100) / 100); }
    else if (e.key === 'Backspace' || e.key === 'Delete') rows[sel].t = null;
    else if (e.key === 'p' || e.key === 'P') toggle();
    else if (e.key === 'ArrowLeft') seekTo(Math.max(0, pos() - 3));
    else used = false;
    if (used) { e.preventDefault(); e.stopPropagation(); draw(); }
  };
  document.addEventListener('keydown', keys, true);
  body.querySelector('#sy-play').addEventListener('click', () => toggle());
  body.querySelector('#sy-back').addEventListener('click', () => seekTo(Math.max(0, pos() - 3)));
  body.querySelector('#sy-clear').addEventListener('click', () => { rows.forEach((r) => { r.t = null; }); sel = 0; draw(); });
  const clock = setInterval(() => { if (!document.body.contains(now)) { clearInterval(clock); return; } now.textContent = stampText(pos()); }, 50);
  draw();
  modal({
    title: `Sync "${track.title}"`, body, width: '680px',
    onClose: () => { clearInterval(clock); document.removeEventListener('keydown', keys, true); },
    buttons: [{ label: 'Cancel' }, { label: 'Save', primary: true, onClick: async () => {
      const text = buildLrc(rows);
      if (!text) { toast('Give at least one line a time first (press Enter while it is sung).', { error: true }); return false; }
      try {
        await api.post('/api/lyrics/manual', { id: track.id, text });
        await api.post('/api/lyrics/prefs', { id: track.id, offset: 0 });            // the times already include any offset
      } catch (e) { toast(e.message, { error: true }); return false; }
      toast('Synced lyrics saved (right-click the cover › Save lyrics to put them next to the song).', { ms: 3200 }); loadLyrics(track);
    } }],
  });
  setTimeout(() => list.focus(), 0);
}

// ------------------------------------------------------------------------------------ cover overlay
export function setLyricsOn(on_) {
  S.layout.lyrics = !!on_;
  if (on_ && S.layout.hideSide) S.layout.hideSide = false;                 // the lyrics live in the info panel: show it
  applyLyricsLayout(); persist();
  ensureLoaded(); kick();
}
export const toggleLyrics = () => setLyricsOn(!S.layout.lyrics);
export function applyLyricsLayout() {
  const wrap = document.getElementById('cover-wrap');
  if (wrap) wrap.classList.toggle('lyr-on', !!S.layout.lyrics);
  for (const id of ['b-lyrics', 'cover-lyr-btn']) { const b = document.getElementById(id); if (b) { b.classList.toggle('on', !!S.layout.lyrics); b.setAttribute('aria-pressed', String(!!S.layout.lyrics)); } }
  const main = document.getElementById('main');
  if (main) main.classList.toggle('hide-side', !!S.layout.hideSide);
  const app = document.getElementById('app');
  if (app) app.classList.toggle('hide-side', !!S.layout.hideSide);
}

// ------------------------------------------------------------------------------------ fullscreen
const fsEls = {};
export const isFullscreen = () => fsOpen;

function setFsMeta(track) {
  if (!track) { fsEls.title.textContent = 'Nothing playing'; fsEls.artist.textContent = ''; fsEls.album.textContent = ''; fsEls.cover.removeAttribute('src'); fsEls.bg.style.backgroundImage = ''; fsEls.root.classList.add('no-art'); return; }
  fsEls.title.textContent = track.title; fsEls.artist.textContent = displayArtist(track); fsEls.album.textContent = [track.album, track.year || ''].filter(Boolean).join(' · ');
  const url = api.coverUrl(track.id, 800);
  if (fsEls.root.dataset.cover !== url) {
    fsEls.root.dataset.cover = url;
    fsEls.root.classList.add('no-art');
    // the slightly blurred, darkened background is made once by the server (a 1536 px picture, kept on disk), not by a screen-sized CSS blur filter
    loadBackdrop(track, { mode: 'full', amount: styleOf(S.settings).blurAmount, sat: 1.2, bright: 0.62 }).then((baked) => {
      if (fsEls.root.dataset.cover !== url) return;
      if (!baked) { fsEls.bg.style.backgroundImage = ''; fsEls.cover.removeAttribute('src'); return; }
      fsEls.bg.style.backgroundImage = `url("${baked}")`; fsEls.cover.src = url; fsEls.root.classList.remove('no-art');
    });
  }
}

export function setFullscreen(open) {
  open = !!open;
  if (open === fsOpen) return;
  fsOpen = open;
  fsEls.root.hidden = !open;
  document.body.classList.toggle('fs-open', open);
  if (open) {
    setFsMeta(P.cur ? P.cur.track : null);
    fsEls.play.innerHTML = P.state === 'playing' || P.state === 'loading' ? ICON.pause : ICON.play;
    ensureLoaded();
    wakeFs();
    fsEls.close.focus();
  }
  if (window.prismHost && window.prismHost.setFullscreen) window.prismHost.setFullscreen(open);
  else if (open && document.documentElement.requestFullscreen && !document.fullscreenElement) document.documentElement.requestFullscreen().catch(() => {});
  else if (!open && document.fullscreenElement && document.exitFullscreen) { domFs = false; document.exitFullscreen().catch(() => {}); }      // (our own exit: its late event must not close a screen opened again meanwhile)
  push(); kick();
}
export const toggleFullscreen = () => setFullscreen(!fsOpen);

let idleTimer = 0;
function wakeFs() {
  fsEls.root.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (fsOpen) fsEls.root.classList.add('idle'); }, 3500);
}

// ------------------------------------------------------------------------------------ init
export function initLyrics({ slider }) {
  const $ = (id) => document.getElementById(id);
  // cover overlay
  const coverView = new LyricsView($('cover-lyrics'), { onSeek: (t) => seekTo(t), onRetry: () => loadLyrics(LY.track, true) });
  views.add({ view: coverView });
  // fullscreen
  Object.assign(fsEls, { root: $('fs'), bg: document.querySelector('#fs .fs-bg'), cover: $('fs-cover'), title: $('fs-title'), artist: $('fs-artist'), album: $('fs-album'),
    close: $('fs-close'), play: $('fs-play'), time: $('fs-time'), fill: document.querySelector('#fs-seek .seek-fill'), thumb: document.querySelector('#fs-seek .seek-thumb') });
  const fsView = new LyricsView($('fs-lyrics'), { onSeek: (t) => seekTo(t), onRetry: () => loadLyrics(LY.track, true) });
  views.add({ view: fsView });
  $('fs-prev').innerHTML = ICON.prev; $('fs-next').innerHTML = ICON.next; fsEls.play.innerHTML = ICON.play; fsEls.close.innerHTML = ICON.fullscreenExit;
  $('fs-prev').addEventListener('click', () => prev());
  $('fs-next').addEventListener('click', () => next(false));
  fsEls.play.addEventListener('click', () => toggle());
  fsEls.close.addEventListener('click', () => setFullscreen(false));
  let dragging = false;
  slider($('fs-seek'), {
    onMove: (f) => { dragging = true; const d = P.cur ? (engine.duration || P.cur.track.duration || 0) : 0; fsEls.fill.style.width = f * 100 + '%'; fsEls.thumb.style.left = f * 100 + '%'; fsEls.time.textContent = `${fmtTime(f * d)} / ${fmtTime(d)}`; },
    onEnd: (f) => { dragging = false; if (P.cur) seekTo(f * (engine.duration || P.cur.track.duration || 0)); },
    onKey: (e) => { if (e.key === 'ArrowRight') { seekTo(engine.position + 5); return true; } if (e.key === 'ArrowLeft') { seekTo(engine.position - 5); return true; } return false; },
  });
  void dragging;
  fsEls.root.addEventListener('mousemove', wakeFs);
  fsEls.root.addEventListener('keydown', wakeFs);
  fsEls.root.addEventListener('mousedown', wakeFs);
  document.addEventListener('fullscreenchange', () => {
    if (document.fullscreenElement) { domFs = true; return; }
    if (domFs) { domFs = false; if (fsOpen && !(window.prismHost && window.prismHost.setFullscreen)) setFullscreen(false); }       // the user left browser fullscreen themselves
  });
  if (window.prismHost && window.prismHost.onFullscreen) window.prismHost.onFullscreen((v) => { if (!v && fsOpen) { fsOpen = true; setFullscreen(false); } });

  // buttons
  const bl = $('b-lyrics'), bf = $('b-full'), cb = $('cover-lyr-btn');
  bl.innerHTML = ICON.lyrics; bf.innerHTML = ICON.fullscreen; cb.innerHTML = `${ICON.lyrics}<span>Lyrics</span>`;
  bl.addEventListener('click', () => toggleLyrics());
  cb.addEventListener('click', () => toggleLyrics());
  bf.addEventListener('click', () => toggleFullscreen());
  const cw = $('cover-wrap'); if (cw) cw.addEventListener('contextmenu', coverMenu);
  fsEls.root.addEventListener('contextmenu', coverMenu);

  // follow playback
  on('nowplaying', ({ track }) => { if (fsOpen) setFsMeta(track); ensureLoaded(); kick(); });
  on('playstate', (s) => { fsEls.play.innerHTML = s === 'playing' || s === 'loading' ? ICON.pause : ICON.play; kick(); });
  on('engine:time', () => { if (wanted() && P.state !== 'playing') kick(); });
  on('settings', () => { applyLyricsLook(); if (wanted() && LY.track) loadLyrics(LY.track); });         // e.g. online lookup switched on/off
  on('theme', () => {});
  on('coverrev', () => { if (fsOpen && P.cur) { fsEls.root.dataset.cover = ''; setFsMeta(P.cur.track); } });
  on('settings', () => { if (fsOpen && P.cur) { fsEls.root.dataset.cover = ''; setFsMeta(P.cur.track); } });        // (the blur strength may have changed)
  applyLyricsLayout(); applyLyricsLook();
  if (S.layout.lyrics) ensureLoaded();
}
/** Settings › Lyrics: how sung lines look (dim | faint | bright) and whether lines fade */
export function applyLyricsLook() {
  const l = (S.settings && S.settings.lyrics) || {}, h = document.documentElement;
  h.dataset.lyPast = ['dim', 'faint', 'bright'].includes(l.past) ? l.past : 'dim';
  h.dataset.lyFade = l.fade === false ? '0' : '1';
}
export { toast };
