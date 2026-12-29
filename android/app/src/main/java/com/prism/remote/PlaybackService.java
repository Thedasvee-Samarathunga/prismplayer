package com.prism.remote;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.drawable.Icon;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/**
 * While the phone plays in Stream mode: keeps the app (and its page) running with the screen off, keeps the Wi-Fi awake for the stream,
 * and shows the song with previous / play-pause / next in a notification, on the lock screen and for headphone / Bluetooth buttons.
 * The buttons go to the page (MainActivity.command), which plays the music.
 */
public class PlaybackService extends Service {
    private static final String CHANNEL = "playback", ACT_PREV = "prev", ACT_TOGGLE = "playpause", ACT_NEXT = "next";
    private static final int NOTE_ID = 1;
    private static PlaybackService running;
    private static boolean pendPlaying, pendBuffering;
    private static String pendTitle = "", pendArtist = "", pendAlbum = "", pendCover = "";
    private static long pendPos = -1, pendDur = 0;
    private static final long PAUSED_KEEP_MS = 10 * 60 * 1000L;   // paused: the notification stays a media notification this long (then it can be swiped)

    private MediaSession session;
    private PowerManager.WakeLock wake;
    private WifiManager.WifiLock wifi;
    private boolean playing, buffering;
    private long position = -1, duration = 0;
    private String title = "", artist = "", album = "", coverUrl = "";
    private final android.os.Handler main = new android.os.Handler(android.os.Looper.getMainLooper());
    private final Runnable letGo = () -> { if (!playing && Build.VERSION.SDK_INT >= 24) stopForeground(Service.STOP_FOREGROUND_DETACH); };
    private Bitmap cover;

    /** the page's state: starts the service when the music starts on this phone, updates it after that */
    static void update(Context c, boolean play, boolean buffering, String title, String artist, String album, String cover, long posMs, long durMs) {
        pendPlaying = play; pendBuffering = buffering; pendTitle = title == null ? "" : title; pendArtist = artist == null ? "" : artist;
        pendAlbum = album == null ? "" : album; pendCover = cover == null ? "" : cover; pendPos = posMs; pendDur = durMs;
        if (running != null) { running.apply(); return; }
        if (!play) return;                       // nothing plays here yet: no notification
        Intent i = new Intent(c, PlaybackService.class);
        if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i); else c.startService(i);
    }
    static void stop(Context c) { if (running != null) running.stopSelf(); }

    @Override
    public void onCreate() {
        super.onCreate();
        running = this;
        NotificationManager nm = getSystemService(NotificationManager.class);
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Playing on this device", NotificationManager.IMPORTANCE_LOW);
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
        session = new MediaSession(this, "Prism");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { MainActivity.command("play"); }
            @Override public void onPause() { MainActivity.command("pause"); }
            @Override public void onSkipToNext() { MainActivity.command("next"); }
            @Override public void onSkipToPrevious() { MainActivity.command("prev"); }
            @Override public void onStop() { MainActivity.command("pause"); }
            @Override public void onSeekTo(long pos) { position = pos; publishState(); MainActivity.command("seek:" + (pos / 1000.0)); }
        });
        session.setActive(true);
        wake = ((PowerManager) getSystemService(POWER_SERVICE)).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "prism:stream");
        wake.setReferenceCounted(false);
        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
        wifi = wm.createWifiLock(Build.VERSION.SDK_INT >= 29 ? WifiManager.WIFI_MODE_FULL_LOW_LATENCY : WifiManager.WIFI_MODE_FULL_HIGH_PERF, "prism:stream");
        wifi.setReferenceCounted(false);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String a = intent != null ? intent.getAction() : null;
        if (a != null) MainActivity.command(a);          // a notification button
        // (Android requires the notification at once after startForegroundService)
        Notification n = build();
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(NOTE_ID, n);
        apply();
        return START_NOT_STICKY;
    }

    private void apply() {
        playing = pendPlaying; buffering = pendBuffering; title = pendTitle; artist = pendArtist; album = pendAlbum;
        if (pendPos >= 0) position = pendPos;
        duration = pendDur;
        if (!pendCover.equals(coverUrl)) { coverUrl = pendCover; cover = null; loadCover(coverUrl); }
        // awake while the music plays (screen off: the stream and the page go on); free again when paused
        if (playing) { if (!wake.isHeld()) wake.acquire(6 * 60 * 60 * 1000L); if (!wifi.isHeld()) wifi.acquire(); }
        else { if (wake.isHeld()) wake.release(); if (wifi.isHeld()) wifi.release(); }
        // the song: title, artist, album, cover and its length (the length gives the notification and lock screen their progress bar)
        MediaMetadata.Builder md = new MediaMetadata.Builder()
                .putString(MediaMetadata.METADATA_KEY_TITLE, title)
                .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
                .putString(MediaMetadata.METADATA_KEY_ALBUM, album)
                .putLong(MediaMetadata.METADATA_KEY_DURATION, duration > 0 ? duration : -1);
        if (cover != null) md.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, cover);
        session.setMetadata(md.build());
        publishState();
        // playing, and for 10 minutes after a pause: a media notification that stays (Android does not end the app meanwhile, and play on the
        // lock screen still works); after that, a paused one can be swiped away
        main.removeCallbacks(letGo);
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        else startForeground(NOTE_ID, build());
        if (!playing) main.postDelayed(letGo, PAUSED_KEEP_MS);
    }

    /** the position at this moment; Android moves the bar on by itself while it plays (speed 1), so this is sent only on changes */
    private void publishState() {
        int st = buffering ? PlaybackState.STATE_BUFFERING : playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED;
        session.setPlaybackState(new PlaybackState.Builder()
                .setActions(PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE | PlaybackState.ACTION_SKIP_TO_NEXT
                        | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO | PlaybackState.ACTION_STOP)
                .setState(st, position >= 0 ? position : PlaybackState.PLAYBACK_POSITION_UNKNOWN, playing && !buffering ? 1f : 0f, android.os.SystemClock.elapsedRealtime())
                .build());
    }

    private void loadCover(String url) {
        if (url == null || url.isEmpty()) return;
        new Thread(() -> {
            try {
                HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
                c.setConnectTimeout(4000); c.setReadTimeout(6000);
                if (c.getResponseCode() == 200) {
                    try (InputStream in = c.getInputStream()) {
                        Bitmap b = BitmapFactory.decodeStream(in);
                        if (b != null && url.equals(coverUrl)) { cover = b; new android.os.Handler(getMainLooper()).post(this::apply); }
                    }
                }
                c.disconnect();
            } catch (Exception ignored) { }
        }).start();
    }

    private PendingIntent action(String a) {
        Intent i = new Intent(this, PlaybackService.class).setAction(a);
        return PendingIntent.getService(this, a.hashCode(), i, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }

    private Notification build() {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP).putExtra(MainActivity.EXTRA_REMOTE, true);
        Notification.Builder b = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.ic_media_play)
                .setContentTitle(title.isEmpty() ? "Prism" : title)
                .setContentText(artist.isEmpty() ? "Playing on this device" : artist)
                .setContentIntent(PendingIntent.getActivity(this, 0, open, PendingIntent.FLAG_IMMUTABLE))
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setOngoing(playing)
                .setShowWhen(false)
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, android.R.drawable.ic_media_previous), "Previous", action(ACT_PREV)).build())
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, playing ? android.R.drawable.ic_media_pause : android.R.drawable.ic_media_play), playing ? "Pause" : "Play", action(ACT_TOGGLE)).build())
                .addAction(new Notification.Action.Builder(Icon.createWithResource(this, android.R.drawable.ic_media_next), "Next", action(ACT_NEXT)).build())
                .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2));
        if (cover != null) b.setLargeIcon(cover);
        return b.build();
    }

    @Override
    public void onDestroy() {
        running = null;
        main.removeCallbacks(letGo);
        if (wake.isHeld()) wake.release();
        if (wifi.isHeld()) wifi.release();
        session.setActive(false);
        session.release();
        stopForeground(true);
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent i) { return null; }
}
