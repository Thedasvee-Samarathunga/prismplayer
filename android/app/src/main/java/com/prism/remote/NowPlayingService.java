package com.prism.remote;

import android.content.BroadcastReceiver;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.MediaMetadata;
import android.media.session.MediaController;
import android.media.session.MediaSessionManager;
import android.media.session.PlaybackState;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.service.notification.NotificationListenerService;

import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Follows what plays on the phone, in any music app (Android shows other apps' playback only to a notification listener, so this is one;
 * it reads no notifications). On a new song it finds the lyrics (LyricsFinder) and keeps the lyrics widgets on the line being sung:
 * a redraw exactly when the next line starts, nothing while paused or with the screen off.
 */
public class NowPlayingService extends NotificationListenerService {
    static NowPlayingService instance;

    /** the app's home screen, while it is open: the song and the line being sung (title, artist, line; "..." when there is none) */
    interface Listener { void onNowPlaying(String title, String artist, String line, String next); }
    private static Listener listener;
    static void listen(Listener l) { listener = l; NowPlayingService s = instance; if (s != null) s.refresh(); else if (l != null) l.onNowPlaying("", "", LyricsWidget.DOTS, ""); }
    private boolean wanted() { return listener != null || LyricsWidget.ids(this).length > 0; }

    /**
     * Connected? Android can drop a notification listener (Samsung's battery care putting the app to sleep, an app update, the process
     * ended) and does not always bring it back by itself. This asks Android to connect it again; if it still has not after a few seconds,
     * it switches the service off and on, which makes Android connect it. Asked at most every 20 s.
     */
    private static long rebindAt;
    static void ensureConnected(Context c) {
        if (instance != null || !hasAccess(c)) return;
        long now = SystemClock.elapsedRealtime();
        if (now - rebindAt < 20000) return;
        rebindAt = now;
        Context app = c.getApplicationContext();
        ComponentName cn = new ComponentName(app, NowPlayingService.class);
        try { requestRebind(cn); } catch (Exception ignored) { }
        new Handler(Looper.getMainLooper()).postDelayed(() -> {
            if (instance != null || !hasAccess(app)) return;
            android.content.pm.PackageManager pm = app.getPackageManager();
            try {
                pm.setComponentEnabledSetting(cn, android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_DISABLED, android.content.pm.PackageManager.DONT_KILL_APP);
                pm.setComponentEnabledSetting(cn, android.content.pm.PackageManager.COMPONENT_ENABLED_STATE_ENABLED, android.content.pm.PackageManager.DONT_KILL_APP);
                requestRebind(cn);
            } catch (Exception ignored) { }
        }, 4000);
    }

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private MediaSessionManager sessions;
    private ComponentName me;
    private MediaController ctl;
    private LyricsFinder finder;
    private LyricsFinder.Song song;
    private String songKey = "", fetchedKey = "";
    private Lyrics lyrics;
    private boolean loading, screenOn = true;
    private int gen;

    static boolean hasAccess(Context c) {
        String on = Settings.Secure.getString(c.getContentResolver(), "enabled_notification_listeners");
        ComponentName cn = new ComponentName(c, NowPlayingService.class);
        return on != null && (on.contains(cn.flattenToString()) || on.contains(cn.flattenToShortString()));     // (some phones keep the short form)
    }

    private final MediaSessionManager.OnActiveSessionsChangedListener changed = this::pick;
    private final MediaController.Callback follow = new MediaController.Callback() {
        @Override public void onMetadataChanged(MediaMetadata m) { onSong(); }
        @Override public void onPlaybackStateChanged(PlaybackState s) { if (!playing(ctl)) pick(null); refresh(); }
        @Override public void onSessionDestroyed() { pick(null); }
    };
    private final BroadcastReceiver screen = new BroadcastReceiver() {
        @Override public void onReceive(Context c, Intent i) { screenOn = !Intent.ACTION_SCREEN_OFF.equals(i.getAction()); refresh(); }
    };
    private final Runnable tick = this::refresh;

    @Override
    public void onListenerConnected() {
        instance = this;
        finder = new LyricsFinder(this);
        me = new ComponentName(this, NowPlayingService.class);
        sessions = getSystemService(MediaSessionManager.class);
        screenOn = ((PowerManager) getSystemService(POWER_SERVICE)).isInteractive();
        IntentFilter f = new IntentFilter(Intent.ACTION_SCREEN_ON); f.addAction(Intent.ACTION_SCREEN_OFF);
        registerReceiver(screen, f);
        try { sessions.addOnActiveSessionsChangedListener(changed, me, main); } catch (SecurityException ignored) { }
        pick(null);
        refresh();
    }

    @Override
    public void onListenerDisconnected() {
        try { requestRebind(new ComponentName(this, NowPlayingService.class)); } catch (Exception ignored) { }    // ask to be connected again at once
        main.removeCallbacks(tick);
        try { sessions.removeOnActiveSessionsChangedListener(changed); } catch (Exception ignored) { }
        try { unregisterReceiver(screen); } catch (Exception ignored) { }
        if (ctl != null) ctl.unregisterCallback(follow);
        ctl = null;
        instance = null;
        LyricsWidget.show(this, null, LyricsWidget.View.dots(""));
    }

    private static boolean playing(MediaController c) {
        PlaybackState s = c != null ? c.getPlaybackState() : null;
        return s != null && (s.getState() == PlaybackState.STATE_PLAYING || s.getState() == PlaybackState.STATE_BUFFERING);
    }

    /** the session to follow: the one playing (the most recent first), else the most recent one */
    private void pick(List<MediaController> list) {
        try { pickNow(list); } catch (Throwable t) { android.util.Log.w("Prism", "choosing the music app", t); }
    }
    private void pickNow(List<MediaController> list) {
        try { if (list == null) list = sessions.getActiveSessions(me); } catch (SecurityException e) { list = null; }
        MediaController best = null;
        if (list != null) {
            for (MediaController c : list) if (playing(c)) { best = c; break; }
            if (best == null && ctl != null) for (MediaController c : list) if (c.getSessionToken().equals(ctl.getSessionToken())) { best = c; break; }
            if (best == null && !list.isEmpty()) best = list.get(0);
        }
        if (best != null && ctl != null && best.getSessionToken().equals(ctl.getSessionToken())) return;
        if (ctl != null) ctl.unregisterCallback(follow);
        ctl = best;
        if (ctl != null) ctl.registerCallback(follow, main);
        onSong();
    }

    private void onSong() {
        MediaMetadata md = ctl != null ? ctl.getMetadata() : null;
        String title = md != null ? md.getString(MediaMetadata.METADATA_KEY_TITLE) : null;
        String artist = md != null ? md.getString(MediaMetadata.METADATA_KEY_ARTIST) : null;
        if (md != null && (artist == null || artist.isEmpty())) artist = md.getString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST);
        String album = md != null ? md.getString(MediaMetadata.METADATA_KEY_ALBUM) : null;
        long dur = md != null ? md.getLong(MediaMetadata.METADATA_KEY_DURATION) : 0;
        LyricsFinder.Song s = title == null || title.isEmpty() ? null : new LyricsFinder.Song(title, artist, album, dur > 0 ? dur / 1000.0 : 0);
        String key = s == null ? "" : s.key();
        if (key.equals(songKey)) { refresh(); return; }
        song = s; songKey = key; lyrics = null; loading = false;
        refresh();
    }

    /** the lyrics of the song that plays, fetched once (and only when there is a widget to show them) */
    private void fetch() {
        if (song == null || loading || songKey.equals(fetchedKey) || !wanted()) return;
        loading = true;
        final int my = ++gen;
        final LyricsFinder.Song s = song;
        final String key = songKey;
        work.execute(() -> {
            Lyrics r = null;
            try { r = finder.find(s); } catch (Exception ignored) { }
            final Lyrics got = r;
            main.post(() -> {
                if (my != gen || !key.equals(songKey)) return;
                lyrics = got; fetchedKey = key; loading = false;
                refresh();
            });
        });
    }

    private long position() {
        PlaybackState s = ctl != null ? ctl.getPlaybackState() : null;
        if (s == null) return 0;
        long p = s.getPosition();
        if (s.getState() == PlaybackState.STATE_PLAYING && s.getLastPositionUpdateTime() > 0)
            p += (long) ((SystemClock.elapsedRealtime() - s.getLastPositionUpdateTime()) * s.getPlaybackSpeed());
        return Math.max(0, p);
    }

    /** draws the widgets for this moment and books the next redraw (the next line's start) */
    void refresh() {
        try { refreshNow(); } catch (Throwable t) {
            android.util.Log.w("Prism", "drawing the lyrics", t);
            main.removeCallbacks(tick); main.postDelayed(tick, 3000);          // try again in a moment
        }
    }
    private void refreshNow() {
        main.removeCallbacks(tick);
        int[] ids = LyricsWidget.ids(this);
        if (!wanted()) return;
        if (!songKey.equals(fetchedKey)) fetch();
        if (!screenOn) return;                                    // the screen is off: nothing to draw; drawn again when it comes on
        long pos = position() + 120;                              // a hair early: the redraw lands as the line starts
        boolean play = playing(ctl);
        long next = -1;
        if (listener != null) {                                   // the home screen
            String line = LyricsWidget.DOTS, after = "";
            if (lyrics != null && lyrics.synced && lyrics.hasText()) {
                int at = lyrics.indexAt(pos);
                if (at >= 0 && !lyrics.lines.get(at).text.isEmpty()) line = lyrics.lines.get(at).text;
                for (int i = at + 1; i < lyrics.lines.size(); i++) if (!lyrics.lines.get(i).text.isEmpty()) { after = lyrics.lines.get(i).text; break; }
                long nt = at + 1 < lyrics.lines.size() ? lyrics.lines.get(at + 1).ms : -1;
                if (nt > 0) next = nt - pos;
            }
            try { listener.onNowPlaying(song != null ? song.title : "", song != null ? song.artist : "", line, after); } catch (Exception ignored) { }
        }
        for (int id : ids) {
            LyricsWidget.Style st = LyricsWidget.Style.of(this, id);
            LyricsWidget.View v = new LyricsWidget.View();
            if (lyrics != null && lyrics.synced && lyrics.hasText()) {
                int at = lyrics.indexAt(pos);
                for (Lyrics.Line l : lyrics.lines) v.lines.add(l.text.isEmpty() ? LyricsWidget.DOTS : l.text);
                if (at < 0) { v.lines.add(0, LyricsWidget.DOTS); v.cur = 0; }       // before the first line
                else v.cur = at;
                long nt = at + 1 < lyrics.lines.size() ? lyrics.lines.get(at + 1).ms : -1;
                if (nt > 0) next = next < 0 ? nt - pos : Math.min(next, nt - pos);
            } else if (lyrics != null && !lyrics.synced && lyrics.hasText() && st.stepPlain && song != null && song.duration > 0) {
                // only unsynced lyrics, and this widget steps through them: evenly over the song (a rough guide)
                List<Lyrics.Line> ls = new java.util.ArrayList<>();
                for (Lyrics.Line l : lyrics.lines) if (!l.text.isEmpty()) ls.add(l);
                double per = song.duration * 1000 / Math.max(1, ls.size());
                int at = (int) Math.min(ls.size() - 1, Math.floor(pos / per));
                for (Lyrics.Line l : ls) v.lines.add(l.text);
                v.cur = Math.max(0, at);
                long nt = (long) ((at + 1) * per);
                next = next < 0 ? nt - pos : Math.min(next, nt - pos);
            } else v.lines.add(LyricsWidget.DOTS);
            LyricsWidget.show(this, new int[] { id }, v);
        }
        if (play && next > 0) main.postDelayed(tick, Math.max(150, Math.min(next, 4000)));   // (4 s at most: a seek in the player is caught soon)
    }

    @Override
    public void onDestroy() { work.shutdownNow(); super.onDestroy(); }
}
