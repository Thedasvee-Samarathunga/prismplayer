// Connect: tells the outside what is playing, and lets the phone remote control the player.
//  * Discord Rich Presence (desktop app): the main process gets { id, playing, position } and builds the activity (electron/discord.js).
//  * Phone remote: the server gets the now-playing state + the current playlist (PUT /api/remote/state), and passes the phone's commands
//    to this window over an event stream (/api/remote/events). Both only run while switched on in Settings > Connect.
import { api } from './api.js';
import { S, on, emit, persist, activePlaylist, getPlaylist, addToPlaylist, setActive, createPlaylist, replacePlaylist } from './state.js';
import { engine } from './player.js';
import { P, toggle, stop, next, prev, seekTo, playIndex, playItem } from './playback.js';
import { ORDERS } from './queue.js';
import { playTracks } from './actions.js';

let deps = { setVol: null, paintOrder: null };
let es = null, stateTimer = 0, lastSent = '', presTimer = 0;
const remoteOn = () => !!(S.settings && S.settings.remote && S.settings.remote.enabled);
const discordOn = () => !!(S.settings && S.settings.discord && S.settings.discord.enabled) && !!(window.prismHost && window.prismHost.setPresence);

// ------------------------------------------------------------------ Discord
function sendPresence() {
  if (!(window.prismHost && window.prismHost.setPresence)) return;
  if (!discordOn() || !P.cur) { window.prismHost.setPresence(null); return; }
  window.prismHost.setPresence({ id: P.cur.track.id, playing: P.state === 'playing' || P.state === 'loading', position: engine.position || 0 });
}

// ------------------------------------------------------------------ phone remote: state out
/** the state the phone sees (also used by tests) */
export function remoteState() {
  const pl = P.cur ? getPlaylist(P.cur.pid) || activePlaylist() : activePlaylist();
  const items = pl ? pl.items : [];
  const t = P.cur ? P.cur.track : null;
  const index = P.cur && pl ? items.findIndex((i) => i.u === P.cur.u) : -1;
  // a window of up to 400 songs around the one that plays (long playlists: the phone still sees where it is); index counts from the playlist's top
  const queueStart = index > 100 ? Math.min(index - 100, Math.max(0, items.length - 400)) : 0;
  return {
    track: t ? { id: t.id, title: t.title, artist: t.artist || t.albumArtist || '', album: t.album || '', duration: engine.duration || t.duration || 0, hasCover: !!t.hasCover } : null,
    playing: P.state === 'playing' || P.state === 'loading', position: P.cur ? engine.position || 0 : 0,
    volume: S.volume, muted: !!S.muted, order: S.order, playlist: pl ? pl.name : '', index, queueStart,
    queue: items.slice(queueStart, queueStart + 400).map((i) => { const x = S.tracks.get(i.id); return x ? { id: x.id, title: x.title, artist: x.artist || x.albumArtist || '', duration: x.duration || 0 } : { id: i.id, title: '(missing)', artist: '', duration: 0 }; }),
  };
}
function sendState(force) {
  if (!remoteOn()) return;
  const st = remoteState();
  const sig = JSON.stringify(Object.assign({}, st, { position: Math.round(st.position / 5) }));      // the position alone changes all the time: only every 5 s (the phone extrapolates)
  if (!force && sig === lastSent) return;
  lastSent = sig;
  api.put ? api.put('/api/remote/state', st).catch(() => {}) : fetch('/api/remote/state', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(st) }).catch(() => {});
}
const soon = () => { clearTimeout(stateTimer); stateTimer = setTimeout(() => sendState(false), 150); };

// ------------------------------------------------------------------ phone remote: commands in
export function runRemote(c) {
  switch (c && c.cmd) {
    case 'playpause': return toggle();
    case 'play': if (P.state !== 'playing') toggle(); return undefined;
    case 'pause': if (P.state === 'playing') toggle(); return undefined;
    case 'next': return next(false);
    case 'prev': return prev();
    case 'stop': return stop();
    case 'seek': return seekTo(Number(c.position) || 0);
    case 'volume': if (deps.setVol) deps.setVol(Number(c.volume) || 0, false); return undefined;
    case 'mute': if (deps.setVol) deps.setVol(S.volume, !S.muted); return undefined;
    case 'order':
      if (ORDERS.some((o) => o.id === c.order)) { S.order = c.order; if (deps.paintOrder) deps.paintOrder(); persist(); emit('order'); }
      return undefined;
    case 'playIndex': {
      const pl = P.cur ? getPlaylist(P.cur.pid) || activePlaylist() : activePlaylist();
      if (pl && pl.items[c.index]) { if (S.activeId !== pl.id) setActive(pl.id); return playIndex(pl.id, c.index); }
      return undefined;
    }
    case 'playTracks': return playTracks(c.ids || []);
    case 'handoff': return handoff(c);
    case 'enqueue': { const pl = P.cur ? getPlaylist(P.cur.pid) || activePlaylist() : activePlaylist(); if (pl) addToPlaylist(pl.id, c.ids || []); return undefined; }
    default: return undefined;
  }
}
/**
 * The phone was playing (stream mode) and gives the music back: the same song at the same place.
 * Songs that came from this window's playlist play on in that playlist; anything else goes into a playlist called "From phone" (never over one of yours).
 */
function handoff(c) {
  const ids = (c.ids || []).filter((id) => S.tracks.has(id));
  if (!ids.length) return undefined;
  const opts = { startAt: Math.max(0, Number(c.position) || 0), autoplay: c.play !== false };
  const pl = P.cur ? getPlaylist(P.cur.pid) || activePlaylist() : activePlaylist();
  const want = (c.ids || [])[c.index || 0];
  if (pl && Number.isInteger(c.plIndex) && pl.items[c.plIndex] && pl.items[c.plIndex].id === want) {
    if (S.activeId !== pl.id) setActive(pl.id);
    return playIndex(pl.id, c.plIndex, opts);
  }
  let mine = S.playlists.find((p) => p.name === 'From phone');
  if (mine) { replacePlaylist(mine.id, ids); setActive(mine.id); } else mine = createPlaylist('From phone', ids);
  const i = Math.max(0, Math.min(mine.items.length - 1, ids.indexOf(want) >= 0 ? ids.indexOf(want) : 0));
  return playItem(mine.id, mine.items[i].u, opts);
}
function openStream() {
  if (es || !remoteOn() || typeof EventSource === 'undefined') return;
  es = new EventSource('/api/remote/events');
  es.onmessage = (e) => { let c = null; try { c = JSON.parse(e.data); } catch (_) { return; } try { runRemote(c); } catch (err) { console.error('[remote]', err); } setTimeout(() => sendState(true), 200); };
  es.onopen = () => sendState(true);
}
function closeStream() { if (es) { es.close(); es = null; } }

export function initConnect({ setVol, paintOrder } = {}) {
  deps = { setVol, paintOrder };
  const changed = () => { soon(); sendPresence(); };
  for (const ev of ['nowplaying', 'playstate', 'order', 'active', 'playlists', 'playlist', 'volume']) on(ev, changed);
  on('engine:seeked', changed);
  // a seek or the slow drift of the clock: every 10 s while playing is enough for both (Discord extrapolates itself, the phone too)
  presTimer = setInterval(() => { if (P.state === 'playing') { sendPresence(); sendState(false); } }, 10000);
  on('settings', () => { if (remoteOn()) { openStream(); sendState(true); } else closeStream(); sendPresence(); });
  if (remoteOn()) openStream();
  sendPresence(); sendState(true);
  return { remoteState, runRemote };
}
void presTimer;
