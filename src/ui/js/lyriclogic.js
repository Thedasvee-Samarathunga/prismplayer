// Pure lyric-timing helpers (no DOM), unit-tested in node.

/**
 * Index of the line that should be highlighted at `pos` seconds: the last line whose time has been reached,
 * or -1 before the first line. `lead` highlights a hair early so the text feels in sync with what is heard.
 * `lines` must be sorted by `t` (the server guarantees that).
 */
export function indexAt(lines, pos, lead = 0.1) {
  if (!lines || !lines.length) return -1;
  const t = pos + lead;
  let lo = 0, hi = lines.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].t <= t) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans;
}

/** What the lyrics views should show for a server answer. */
export function stateOf(data) {
  if (!data) return 'none';
  if (data.instrumental) return 'instrumental';
  if (data.found && data.lines && data.lines.some((l) => l.text)) return 'lines';
  return 'none';
}

/** Short human text for where the lyrics came from. */
export function sourceLabel(data) {
  if (!data || !data.found || !data.source) return '';
  return data.synced ? `${data.source} · synced` : `${data.source} · not synced`;
}

/** 83.5 -> "1:23.50" (the sync editor) */
export function stampText(sec) {
  const cs = Math.max(0, Math.round((sec || 0) * 100));
  return `${Math.floor(cs / 6000)}:${String(Math.floor((cs % 6000) / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}`;
}
/** The sync editor's rows [{t, text}] -> LRC text: only lines with a time, sorted; '' when no line has one */
export function buildLrc(rows) {
  const st = (rows || []).filter((r) => r && r.t != null && Number.isFinite(r.t)).map((r, i) => ({ t: r.t, text: String(r.text || ''), i })).sort((a, b) => a.t - b.t || a.i - b.i);
  if (!st.length) return '';
  return st.map((r) => {
    const cs = Math.max(0, Math.round(r.t * 100));
    return `[${String(Math.floor(cs / 6000)).padStart(2, '0')}:${String(Math.floor((cs % 6000) / 100)).padStart(2, '0')}.${String(cs % 100).padStart(2, '0')}]${r.text}`;
  }).join('\n') + '\n';
}
/** The per-song timing offset after a nudge (ms; limited to ±10 minutes, rounded to 10 ms; tiny leftovers snap to 0) */
export function nudge(now, ms) {
  let v = Math.round(((Number(now) || 0) + ms) / 10) * 10;
  if (Math.abs(v) < 10) v = 0;
  return Math.max(-600000, Math.min(600000, v));
}
