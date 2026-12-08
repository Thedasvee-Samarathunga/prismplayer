// User-level actions shared by menus, lists and shortcuts.
import { api, bumpCoverRev } from './api.js';
import { S, activePlaylist, addToPlaylist, replacePlaylist, createPlaylist, loadLibrary, emit } from './state.js';
import { playItem } from './playback.js';
import { toast, browseDialog } from './dialogs.js';
import { editTagsDialog } from './tagdialog.js';

export function playTracks(ids) {
  const pl = activePlaylist();
  const items = replacePlaylist(pl.id, ids);
  if (items.length) playItem(pl.id, items[0].u);
}

// double-click on a single track in the library: play the entry in the current playlist, or append it
export function playSingle(id) {
  const pl = activePlaylist();
  const existing = pl.items.find((i) => i.id === id);
  if (existing) return playItem(pl.id, existing.u);
  const [it] = addToPlaylist(pl.id, [id]);
  if (it) playItem(pl.id, it.u);
}

export function enqueue(ids) {
  const pl = activePlaylist();
  const n = addToPlaylist(pl.id, ids).length;
  if (n) toast(`Added ${n} track${n > 1 ? 's' : ''} to “${pl.name}”`, { ms: 2200 });
}

export function enqueueNew(ids, name) {
  createPlaylist(name, ids);
}

export async function addFilesToPlaylist() {
  const paths = await browseDialog({ mode: 'files', title: 'Add files or folders to the playlist' });
  if (!paths) return;
  await addPathsToPlaylist(paths);
}

export async function addPathsToPlaylist(paths, at = null) {
  try {
    const r = await api.addPaths(paths);
    if (!r.tracks.length) return toast('No playable audio files found.', { error: true });
    await loadLibrary();
    const pl = activePlaylist();
    addToPlaylist(pl.id, r.tracks.map((t) => t.id), at);
    toast(`Added ${r.tracks.length} track${r.tracks.length > 1 ? 's' : ''}`, { ms: 2200 });
  } catch (e) { toast('Could not add files: ' + e.message, { error: true }); }
}

export function rescan() {
  api.scan().then(() => emit('scan-start')).catch((e) => toast(e.message, { error: true }));
}

// Edit metadata (the tag editor, tagdialog.js)
export const editTags = (ids) => editTagsDialog(ids);
// Album art: the picture of the song's album is looked for online (MusicBrainz / Cover Art Archive, Deezer, iTunes). Pictures are kept in Prism's own folder, never put into the music files.
export async function downloadArt(id) {
  if (!id) return;
  const t = toast('Looking for the album cover…', { ms: 20000 });
  try {
    const r = await api.artEnsure(id, true);
    t.close();
    if (r.found) { bumpCoverRev(); emit('coverrev'); toast(`Album cover found (${r.source}).`, { ms: 2800 }); }
    else toast(r.reason || 'No cover was found for this album.', { error: true, ms: 5000 });
  } catch (e) { t.close(); toast('Could not look for the cover: ' + e.message, { error: true }); }
}
// "Download missing album art automatically" (Settings > Album art): when a song without any picture starts, its album is looked up once per session.
const triedArt = new Set();
export function autoArt(track) {
  if (!track || track.hasCover || !track.album || !(S.settings.art && S.settings.art.auto)) return;
  const key = `${track.albumArtist || track.artist}|${track.album}`.toLowerCase();
  if (triedArt.has(key)) return; triedArt.add(key);
  api.artEnsure(track.id, false).then((r) => { if (r && r.found) { bumpCoverRev(); emit('coverrev'); } }).catch(() => {});
}
// "Open containing folder": the server opens it (Explorer with the file selected on Windows). If the file is missing it opens the nearest folder.
export async function revealTrack(id) {
  if (!id) return;
  try {
    const r = await api.post('/api/reveal', { id });
    if (r.fallback) toast('That file is missing, so its folder was opened instead.', { ms: 3500 });
  } catch (e) { toast(e.message || 'Could not open the folder.', { error: true }); }
}

// Bulk lyrics search (playlist / library > right-click > Search for lyrics): the server looks the songs up one by one in the background,
// with the normal rules (sources, cache, "keep lyrics found online"). A toast shows how far it is and can stop it.
let lyricsPoll = 0;
export async function searchLyrics(ids) {
  ids = Array.from(new Set((ids || []).filter(Boolean)));
  if (!ids.length) { toast('Select some songs first.', { ms: 2200 }); return; }
  const l = (S.settings && S.settings.lyrics) || {};
  if (l.online === false) { toast('Online lyrics lookup is off (Settings › Lyrics).', { error: true, ms: 4000 }); return; }
  let st;
  try { st = await api.post('/api/lyrics/bulk', { ids }); } catch (e) { toast('Could not start: ' + e.message, { error: true }); return; }
  if (st.running && st.total !== ids.length && st.done) toast('A lyrics search is already running; this one waits until it has finished.', { ms: 3000 });
  const tt = toast('', { ms: 3600000, action: { label: 'Stop', onClick: () => api.post('/api/lyrics/bulk', { stop: true }).catch(() => {}) } });
  const show = (x) => { if (tt && tt.set) tt.set(`Lyrics: ${x.done} of ${x.total} songs · ${x.found} found (${x.synced} synced)${x.saved ? ` · ${x.saved} saved` : ''}`); };
  show(st);
  clearInterval(lyricsPoll);
  lyricsPoll = setInterval(async () => {
    try { st = await api.get('/api/lyrics/bulk'); } catch (_) { return; }
    show(st);
    if (!st.running) {
      clearInterval(lyricsPoll); if (tt && tt.close) tt.close();
      toast(`Lyrics search ${st.stop ? 'stopped' : 'finished'}: ${st.found} of ${st.done} songs have lyrics (${st.synced} synced)${st.failed ? `, ${st.failed} could not be checked online` : ''}.`, { ms: 6000 });
    }
  }, 800);
}
