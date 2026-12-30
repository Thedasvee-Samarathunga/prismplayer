package com.prism.remote;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsetsController;
import android.webkit.JavascriptInterface;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import org.json.JSONObject;

import java.lang.ref.WeakReference;
import java.util.List;

/**
 * Prism for Android. It opens on a home screen: the song playing on this phone with its lyrics line, the Remote (the phone page that Prism
 * serves on the home network: Remote / Stream, lyrics, visualizers; found on the Wi-Fi with "Find my PC", no address to type) and the lyrics widget.
 * The Remote keeps running behind the home screen (Stream mode plays on); the app adds what a browser tab cannot: music with the screen off
 * (PlaybackService), notification / lock-screen / headphone controls, no reload when the phone turns, system bars in the song's colours.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "prism", KEY_URL = "url";
    static final int DEFAULT_PORT = 17614;
    static final String EXTRA_REMOTE = "com.prism.remote.OPEN_REMOTE";
    private static final int BG = 0xFF121212, CARD = 0xFF1C1C1E, PINK = 0xFFFF6B9D, FG = 0xFFF2F2F2, DIM = 0xFFA8A8A8;
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    private final Handler main = new Handler(Looper.getMainLooper());
    private FrameLayout root, remoteBox;
    private ScrollView home;
    private WebView web;
    private View errorView;
    private boolean streaming, playing, askedNotify, inRemote, scanning;
    // home screen parts
    private LinearLayout nowCard;
    private TextView nowSong, nowLine, nowNext, remoteStatus, widgetStatus;
    private Button remoteMain, remoteFind, remoteType, widgetAdd, widgetAccess, widgetSettings, widgetBattery;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        current = new WeakReference<>(this);
        root = new FrameLayout(this);
        root.setBackgroundColor(BG);
        remoteBox = new FrameLayout(this);
        remoteBox.setVisibility(View.GONE);
        root.addView(remoteBox, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        home = buildHome();
        root.addView(home, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        bars("#121212");
        if (getIntent() != null && getIntent().getBooleanExtra(EXTRA_REMOTE, false) && savedUrl() != null) openRemote();
    }

    @Override
    protected void onNewIntent(Intent i) {
        super.onNewIntent(i);
        if (i != null && i.getBooleanExtra(EXTRA_REMOTE, false) && savedUrl() != null) openRemote();      // the music notification: back to the Remote
    }

    // ================================================================== the home screen
    private ScrollView buildHome() {
        ScrollView sv = new ScrollView(this);
        sv.setBackgroundColor(BG);
        sv.setFillViewport(true);
        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(20), dp(26), dp(20), dp(30));
        sv.addView(col);

        LinearLayout head = new LinearLayout(this);
        head.setGravity(Gravity.CENTER_VERTICAL);
        ImageView icon = new ImageView(this);
        try { icon.setImageDrawable(getPackageManager().getApplicationIcon(getPackageName())); } catch (Exception ignored) { }
        head.addView(icon, new LinearLayout.LayoutParams(dp(44), dp(44)));
        TextView title = text("Prism", 30, true, FG);
        title.setPadding(dp(12), 0, 0, 0);
        head.addView(title);
        col.addView(head);

        // what plays on this phone, with the line being sung (from any music app; needs the same access as the widget)
        nowCard = card(col);
        nowCard.addView(text("Now playing", 13, true, PINK));
        nowSong = text("", 14, false, DIM);
        nowLine = text(LyricsWidget.DOTS, 24, true, FG);
        nowLine.setPadding(0, dp(6), 0, dp(2));
        nowNext = text("", 16, false, 0xFF8A8A8A);
        nowCard.addView(nowSong); nowCard.addView(nowLine); nowCard.addView(nowNext);

        // the Remote
        LinearLayout rc = card(col);
        rc.addView(text("Remote", 20, true, FG));
        rc.addView(text("Control Prism on your PC, or stream your music from it to this phone (Stream mode), with its lyrics and visualizers.", 14, false, DIM));
        remoteStatus = text("", 13, false, DIM);
        remoteStatus.setPadding(0, dp(8), 0, 0);
        rc.addView(remoteStatus);
        remoteMain = button("", true, v -> { if (savedUrl() != null) openRemote(); else findPc(); });
        rc.addView(remoteMain, wide());
        LinearLayout rr = new LinearLayout(this);
        remoteFind = button("Find my PC", false, v -> findPc());
        remoteType = button("Type the address", false, v -> askAddress(null));
        rr.addView(remoteFind, half()); rr.addView(remoteType, half());
        rc.addView(rr);

        // the lyrics widget
        LinearLayout wc = card(col);
        wc.addView(text("Lyrics widget", 20, true, FG));
        wc.addView(text("Live synced lyrics on your home screen for whatever plays: Spotify, Samsung Music, YouTube Music, Prism. Any colour, any size.", 14, false, DIM));
        widgetStatus = text("", 13, false, DIM);
        widgetStatus.setPadding(0, dp(8), 0, 0);
        wc.addView(widgetStatus);
        widgetAccess = button("Allow access", true, v -> openAccess());
        wc.addView(widgetAccess, wide());
        widgetBattery = button("Keep Prism running", true, v -> keepRunning());
        wc.addView(widgetBattery, wide());
        LinearLayout wr = new LinearLayout(this);
        widgetAdd = button("Add to home screen", false, v -> pinWidget());
        widgetSettings = button("Widget settings", false, v -> widgetSettings());
        wr.addView(widgetAdd, half()); wr.addView(widgetSettings, half());
        wc.addView(wr);

        TextView foot = text("", 12, false, 0xFF6E6E6E);
        try { foot.setText("Prism for Android " + getPackageManager().getPackageInfo(getPackageName(), 0).versionName); } catch (Exception ignored) { }
        foot.setPadding(0, dp(22), 0, 0);
        foot.setGravity(Gravity.CENTER);
        col.addView(foot);
        return sv;
    }

    /** the home screen's state: the PC, the widget's access, the song playing */
    private void paintHome() {
        String url = savedUrl();
        if (!scanning) remoteStatus.setText(url != null ? "Your PC: " + url.replaceFirst("^http://", "").replaceFirst("/$", "") : "Not connected yet. Prism finds your PC on this Wi-Fi.");
        remoteMain.setText(url != null ? (web != null ? "Back to the remote" : "Open the remote") : "Find my PC");
        remoteFind.setVisibility(url != null ? View.VISIBLE : View.GONE);
        boolean access = NowPlayingService.hasAccess(this);
        int widgets = LyricsWidget.ids(this).length;
        widgetStatus.setText(!access ? "Needs notification access once (Android's only way to see another app's music; nothing is read from your notifications)."
                : widgets > 0 ? "On your home screen" + (widgets > 1 ? " (" + widgets + " widgets)" : "") + ". Tap a widget for its colours and style." : "Ready. Add it to your home screen.");
        widgetAccess.setVisibility(access ? View.GONE : View.VISIBLE);
        boolean awake = ((android.os.PowerManager) getSystemService(POWER_SERVICE)).isIgnoringBatteryOptimizations(getPackageName());
        widgetBattery.setVisibility(access && !awake ? View.VISIBLE : View.GONE);
        if (access && !awake) widgetStatus.setText(widgetStatus.getText() + "\n\nSamsung's battery care can put Prism to sleep after a while, and then the lyrics stop following the music. "
                + "Keep Prism running to stop that (also: Settings › Battery › Background usage limits: Prism should not be in Sleeping apps).");
        boolean canPin = AppWidgetManager.getInstance(this).isRequestPinAppWidgetSupported();
        widgetAdd.setVisibility(canPin ? View.VISIBLE : View.GONE);
        widgetSettings.setVisibility(widgets > 0 ? View.VISIBLE : View.GONE);
        nowCard.setVisibility(access ? View.VISIBLE : View.GONE);
    }

    private void showHome() {
        NowPlayingService.ensureConnected(this);
        inRemote = false;
        home.setVisibility(View.VISIBLE);
        remoteBox.setVisibility(View.GONE);
        bars("#121212");
        paintHome();
        NowPlayingService.listen(this::onNowPlaying);
    }

    private void onNowPlaying(String title, String artist, String line, String next) {
        main.post(() -> {
            boolean down = NowPlayingService.instance == null && NowPlayingService.hasAccess(this);      // access given, but Android has not connected it (yet)
            nowSong.setText(title.isEmpty() ? (down ? "Connecting to your music apps…" : "Nothing is playing on this phone") : artist.isEmpty() ? title : title + "  ·  " + artist);
            String l = line.isEmpty() ? LyricsWidget.DOTS : line;
            if (l.contentEquals(nowLine.getText()) && next.contentEquals(nowNext.getText())) return;
            // a smooth scroll: the lines slide up and fade out, the new ones slide up into place
            float d = dp(18);
            android.view.animation.Interpolator out = new android.view.animation.AccelerateInterpolator(1.5f), in = new android.view.animation.DecelerateInterpolator(2f);
            nowLine.animate().cancel(); nowNext.animate().cancel();
            nowNext.animate().translationY(-d).alpha(0f).setDuration(200).setInterpolator(out).start();
            nowLine.animate().translationY(-d).alpha(0f).setDuration(200).setInterpolator(out).withEndAction(() -> {
                nowLine.setText(l);
                nowNext.setText(next);
                nowNext.setVisibility(next.isEmpty() ? View.GONE : View.VISIBLE);
                nowLine.setTranslationY(d); nowNext.setTranslationY(d * 1.6f);
                nowLine.animate().translationY(0).alpha(1f).setDuration(380).setInterpolator(in).start();
                nowNext.animate().translationY(0).alpha(1f).setDuration(460).setInterpolator(in).start();
            }).start();
        });
    }

    // ------------------------------------------------------------------ the lyrics widget from here
    private void openAccess() {
        Intent i = Build.VERSION.SDK_INT >= 30
                ? new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS).putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, new ComponentName(this, NowPlayingService.class).flattenToString())
                : new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
        try { startActivity(i); } catch (Exception e) { startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)); }
        if (Build.VERSION.SDK_INT >= 33) main.postDelayed(() -> {
            if (!NowPlayingService.hasAccess(this)) toastLong("If Android says it is restricted: App info, ⋮ at the top right, \"Allow restricted settings\", then Allow access again.");
        }, 600);
    }
    /** asks Android (once, with a yes from the user) not to put Prism to sleep: the lyrics keep following the music */
    private void keepRunning() {
        try { startActivity(new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()))); }
        catch (Exception e) { try { startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)); } catch (Exception ignored) { } }
    }
    private void pinWidget() {
        AppWidgetManager m = AppWidgetManager.getInstance(this);
        PendingIntent done = PendingIntent.getActivity(this, 7, new Intent(this, MainActivity.class), PendingIntent.FLAG_IMMUTABLE);
        try { m.requestPinAppWidget(new ComponentName(this, LyricsWidget.class), null, done); }
        catch (Exception e) { toastLong("Long-press your home screen, choose Widgets, then Prism lyrics."); }
    }
    private void widgetSettings() {
        int[] ids = LyricsWidget.ids(this);
        if (ids.length == 0) return;
        startActivity(new Intent(this, WidgetConfigActivity.class).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, ids[0]));
    }

    // ------------------------------------------------------------------ finding the PC on the Wi-Fi
    private void findPc() {
        if (scanning) return;
        if (PcFinder.ownAddress(this) == null) { remoteStatus.setText("This phone is not on a Wi-Fi network. Join the same Wi-Fi as your PC, or type the address."); return; }
        scanning = true;
        remoteStatus.setText("Looking for Prism on this Wi-Fi…");
        remoteMain.setEnabled(false); remoteFind.setEnabled(false);
        new Thread(() -> {
            List<String> found = PcFinder.find(this);
            main.post(() -> {
                scanning = false;
                remoteMain.setEnabled(true); remoteFind.setEnabled(true);
                if (found.isEmpty()) {
                    paintHome();
                    remoteStatus.setText("Prism was not found on this Wi-Fi. On the PC: open Prism, Settings › Connect, turn on the phone remote. "
                            + "Or type the address it shows there (a different port is not searched).");
                    return;
                }
                if (found.size() == 1) { use(found.get(0)); return; }
                String[] names = new String[found.size()];
                for (int i = 0; i < names.length; i++) names[i] = found.get(i).replaceFirst("^http://", "").replaceFirst("/$", "");
                new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert).setTitle("Prism on this Wi-Fi")
                        .setItems(names, (d, w) -> use(found.get(w))).show();
            });
        }).start();
    }
    private void use(String url) {
        String old = savedUrl();
        getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
        if (web != null && !url.equals(old)) web.loadUrl(url);
        openRemote();
    }

    // ================================================================== the Remote (Prism's phone page)
    private String savedUrl() { return getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, null); }

    private void openRemote() {
        String url = savedUrl();
        if (url == null) { findPc(); return; }
        NowPlayingService.listen(null);
        inRemote = true;
        if (web == null) { makeWeb(); web.loadUrl(url); }
        home.setVisibility(View.GONE);
        remoteBox.setVisibility(View.VISIBLE);
    }

    private void makeWeb() {
        web = new WebView(this);
        remoteBox.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                       // the login, the mode, the phone's playlist
        s.setMediaPlaybackRequiresUserGesture(false);       // the next song starts by itself
        s.setUseWideViewPort(true);                         // the page's own viewport (tablets lay it out 1.2x larger)
        s.setLoadWithOverviewMode(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        web.setBackgroundColor(BG);
        web.addJavascriptInterface(new Bridge(), "PrismApp");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl(), home = savedUrl() != null ? Uri.parse(savedUrl()) : null;
                if (home != null && u.getHost() != null && u.getHost().equals(home.getHost()) && u.getPort() == home.getPort()) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception ignored) { }
                return true;
            }
            @Override
            public void onReceivedError(WebView v, WebResourceRequest r, WebResourceError e) {
                if (r.isForMainFrame()) showError("Prism could not be reached at " + savedUrl() + "\n\n" + e.getDescription()
                        + "\n\nIs Prism open on the PC, with the phone remote on (Settings › Connect), and is this device on the same Wi-Fi?");
            }
            @Override
            public void onPageFinished(WebView v, String url) { if (errorView != null && !url.startsWith("data:")) hideError(); }
        });
    }

    /** "192.168.1.20", "192.168.1.20:17614" or a full http:// address -> "http://192.168.1.20:17614/" (null: not an address) */
    static String normalize(String in) {
        if (in == null) return null;
        String t = in.trim();
        if (t.isEmpty()) return null;
        if (!t.matches("(?i)^https?://.*")) t = "http://" + t;
        Uri u = Uri.parse(t);
        if (u.getHost() == null || u.getHost().isEmpty()) return null;
        int port = u.getPort() > 0 ? u.getPort() : DEFAULT_PORT;
        return u.getScheme().toLowerCase() + "://" + u.getHost() + ":" + port + "/";
    }

    private void askAddress(String note) {
        final EditText in = new EditText(this);
        in.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        in.setSingleLine(true);
        in.setHint("192.168.1.20:17614");
        String cur = savedUrl();
        if (cur != null) in.setText(cur.replaceFirst("^http://", "").replaceFirst("/$", ""));
        LinearLayout box = new LinearLayout(this);
        box.setPadding(dp(22), dp(8), dp(22), 0);
        box.addView(in, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        AlertDialog d = new AlertDialog.Builder(this, android.R.style.Theme_DeviceDefault_Dialog_Alert)
                .setTitle("Your PC running Prism")
                .setMessage((note != null ? note + "\n\n" : "") + "The address Prism shows in Settings › Connect (same Wi-Fi), for example 192.168.1.20:17614.")
                .setView(box)
                .setNegativeButton("Cancel", null)
                .setPositiveButton("Connect", null)
                .create();
        d.setOnShowListener(x -> d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(b -> {
            String url = normalize(in.getText().toString());
            if (url == null) { in.setError("That is not an address"); return; }
            d.dismiss();
            hideError();
            use(url);
        }));
        d.show();
    }

    private void showError(String text) {
        hideError();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(28), dp(28), dp(28), dp(28));
        box.setBackgroundColor(BG);
        TextView tv = text(text, 16, false, 0xFFE8E8E8);
        tv.setGravity(Gravity.CENTER);
        box.addView(tv);
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER);
        row.setPadding(0, dp(18), 0, 0);
        row.addView(button("Try again", true, v -> { hideError(); web.loadUrl(savedUrl()); }));
        row.addView(button("Find my PC", false, v -> { hideError(); showHome(); findPc(); }));
        row.addView(button("Home", false, v -> showHome()));
        box.addView(row);
        errorView = box;
        remoteBox.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }
    private void hideError() { if (errorView != null) { remoteBox.removeView(errorView); errorView = null; } }

    // ------------------------------------------------------------------ the page tells the app what it does
    private class Bridge {
        @JavascriptInterface
        public void state(String json) {
            runOnUiThread(() -> {
                try {
                    JSONObject o = new JSONObject(json);
                    boolean stream = o.optBoolean("stream"), play = o.optBoolean("playing");
                    if (inRemote) bars(o.optString("color", "#121212"));
                    if (stream && play && !askedNotify) askNotifications();
                    if (stream) PlaybackService.update(MainActivity.this, play, o.optBoolean("buffering"), o.optString("title"), o.optString("artist"), o.optString("album"),
                            o.optString("cover"), o.optLong("position", -1), o.optLong("duration", 0));
                    else if (streaming) PlaybackService.stop(MainActivity.this);
                    streaming = stream;
                    playing = stream && play;
                } catch (Exception ignored) { }
            });
        }
        /** the PC and this phone's login there: the lyrics widget asks Prism for lyrics too (your .lrc files, all its sources) */
        @JavascriptInterface
        public void link(String base, String token) {
            if (base == null || token == null || !base.startsWith("http")) return;
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString("pc_base", base).putString("pc_token", token).apply();
        }
        @JavascriptInterface
        public void changeAddress() { runOnUiThread(() -> askAddress(null)); }
        /** the app's home screen (the Remote keeps running behind it) */
        @JavascriptInterface
        public void home() { runOnUiThread(MainActivity.this::showHome); }
    }

    /** notification controls (Android 13+ asks once) */
    private void askNotifications() {
        askedNotify = true;
        if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 1);
    }

    /** the status and navigation bars in the page's background colour, with light or dark icons to match */
    private void bars(String hex) {
        int c;
        try { c = Color.parseColor(hex); } catch (Exception e) { return; }
        Window w = getWindow();
        w.setStatusBarColor(c);
        w.setNavigationBarColor(c);
        boolean light = (0.299 * Color.red(c) + 0.587 * Color.green(c) + 0.114 * Color.blue(c)) > 150;
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController ic = w.getInsetsController();
            if (ic != null) {
                int m = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                ic.setSystemBarsAppearance(light ? m : 0, m);
            }
        } else {
            int f = w.getDecorView().getSystemUiVisibility();
            f = light ? (f | View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR) : (f & ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR & ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
            w.getDecorView().setSystemUiVisibility(f);
        }
    }

    // ------------------------------------------------------------------ commands from the notification / lock screen / headphones
    static void command(String c) {
        MainActivity a = current.get();
        if (a == null || a.web == null) return;
        a.runOnUiThread(() -> {
            // the page may be resting (paused in the background): wake it first, or play from the lock screen would do nothing
            a.web.onResume(); a.web.resumeTimers();
            a.web.evaluateJavascript("window.__prismCmd && window.__prismCmd('" + c.replace("'", "") + "')", null);
        });
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (inRemote && web != null) {
            // the page closes what it has open (full-screen lyrics, the big visualizer); otherwise back to the home screen (the Remote keeps running)
            web.evaluateJavascript("window.__prismCmd ? window.__prismCmd('back') : false", r -> { if (!"true".equals(r)) showHome(); });
            return;
        }
        if (playing) moveTaskToBack(true);              // music plays from the Remote: keep it going
        else super.onBackPressed();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (!inRemote) showHome();
    }
    @Override
    protected void onPause() { super.onPause(); NowPlayingService.listen(null); }

    @Override
    protected void onStart() { super.onStart(); if (web != null) { web.onResume(); web.resumeTimers(); } }

    @Override
    protected void onStop() {
        super.onStop();
        // with the screen off or in the background: the page keeps running while it streams (the next song, the PC follows); otherwise it rests
        if (web != null && !playing) { web.onPause(); web.pauseTimers(); }
    }

    @Override
    protected void onDestroy() {
        NowPlayingService.listen(null);
        if (isFinishing()) PlaybackService.stop(this);
        if (web != null) web.destroy();
        super.onDestroy();
    }

    // ------------------------------------------------------------------ small builders
    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }
    private TextView text(String s, int sp, boolean bold, int color) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(sp); t.setTextColor(color); t.setLineSpacing(0, 1.15f);
        t.setTypeface(LyricsWidget.font(this, bold));
        t.setPadding(0, dp(3), 0, dp(3));
        return t;
    }
    private LinearLayout card(LinearLayout col) {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setPadding(dp(18), dp(16), dp(18), dp(16));
        GradientDrawable g = new GradientDrawable(); g.setColor(CARD); g.setCornerRadius(dp(20));
        l.setBackground(g);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(16);
        col.addView(l, lp);
        return l;
    }
    private Button button(String s, boolean primary, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(s); b.setAllCaps(false); b.setTextSize(15);
        b.setTypeface(LyricsWidget.font(this, true));
        b.setTextColor(primary ? 0xFF1A0A12 : FG);
        GradientDrawable g = new GradientDrawable(); g.setColor(primary ? PINK : 0xFF2C2C2E); g.setCornerRadius(dp(14));
        b.setBackground(g);
        b.setPadding(dp(14), 0, dp(14), 0);
        b.setOnClickListener(l);
        return b;
    }
    private LinearLayout.LayoutParams wide() { LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(50)); lp.topMargin = dp(12); return lp; }
    private LinearLayout.LayoutParams half() { LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(0, dp(46), 1); lp.topMargin = dp(8); lp.rightMargin = dp(4); lp.leftMargin = dp(4); return lp; }
    private void toastLong(String s) { android.widget.Toast.makeText(this, s, android.widget.Toast.LENGTH_LONG).show(); }

    static Context app(Context c) { return c.getApplicationContext(); }
}
