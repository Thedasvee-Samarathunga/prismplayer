package com.prism.remote;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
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
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONObject;

import java.lang.ref.WeakReference;

/**
 * Prism Remote: the phone page that Prism serves on the home network (Settings > Connect), in an app.
 * The page does everything (Remote / Stream, lyrics, visualizers); the app adds what a browser tab cannot:
 * music that keeps going with the screen off (PlaybackService), notification / lock-screen / headphone controls,
 * no reload when the phone turns, system bars in the song's colours.
 */
public class MainActivity extends Activity {
    private static final String PREFS = "prism", KEY_URL = "url";
    static final int DEFAULT_PORT = 17614;
    private static WeakReference<MainActivity> current = new WeakReference<>(null);

    private WebView web;
    private FrameLayout root;
    private View errorView;
    private boolean streaming, playing, askedNotify;

    @Override
    protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        current = new WeakReference<>(this);
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#121212"));
        web = new WebView(this);
        root.addView(web, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        bars("#121212");

        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);                       // the login, the mode, the phone's playlist
        s.setMediaPlaybackRequiresUserGesture(false);       // the next song starts by itself
        s.setUseWideViewPort(true);                         // the page's own viewport (tablets lay it out 1.2x larger)
        s.setLoadWithOverviewMode(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        web.setBackgroundColor(Color.parseColor("#121212"));
        web.addJavascriptInterface(new Bridge(), "PrismApp");
        web.setWebChromeClient(new WebChromeClient());
        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl(), home = Uri.parse(savedUrl());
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

        if (saved != null) web.restoreState(saved);
        else if (savedUrl() == null) askAddress(null);
        else web.loadUrl(savedUrl());
    }

    // ------------------------------------------------------------------ the PC's address
    private String savedUrl() { return getSharedPreferences(PREFS, MODE_PRIVATE).getString(KEY_URL, null); }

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
                .setMessage((note != null ? note + "\n\n" : "") + "Type the address that Prism shows in Settings › Connect (same Wi-Fi), for example 192.168.1.20:17614.")
                .setView(box)
                .setCancelable(cur != null)
                .setPositiveButton("Connect", null)
                .create();
        d.setOnShowListener(x -> d.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(b -> {
            String url = normalize(in.getText().toString());
            if (url == null) { in.setError("That is not an address"); return; }
            getSharedPreferences(PREFS, MODE_PRIVATE).edit().putString(KEY_URL, url).apply();
            d.dismiss();
            hideError();
            web.loadUrl(url);
        }));
        d.show();
    }

    private void showError(String text) {
        hideError();
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setPadding(dp(28), dp(28), dp(28), dp(28));
        box.setBackgroundColor(Color.parseColor("#121212"));
        TextView tv = new TextView(this);
        tv.setText(text);
        tv.setTextColor(Color.parseColor("#e8e8e8"));
        tv.setTextSize(16);
        tv.setGravity(Gravity.CENTER);
        box.addView(tv);
        Button again = new Button(this), change = new Button(this);
        again.setText("Try again");
        change.setText("Change the address");
        again.setOnClickListener(v -> { hideError(); web.loadUrl(savedUrl()); });
        change.setOnClickListener(v -> askAddress(null));
        LinearLayout row = new LinearLayout(this);
        row.setGravity(Gravity.CENTER);
        row.setPadding(0, dp(18), 0, 0);
        row.addView(again);
        row.addView(change);
        box.addView(row);
        errorView = box;
        root.addView(box, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
    }
    private void hideError() { if (errorView != null) { root.removeView(errorView); errorView = null; } }
    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }

    // ------------------------------------------------------------------ the page tells the app what it does
    private class Bridge {
        @JavascriptInterface
        public void state(String json) {
            runOnUiThread(() -> {
                try {
                    JSONObject o = new JSONObject(json);
                    boolean stream = o.optBoolean("stream"), play = o.optBoolean("playing");
                    bars(o.optString("color", "#121212"));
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
        /** "Change the address" from the page (long-press on the logo, or a link) */
        @JavascriptInterface
        public void changeAddress() { runOnUiThread(() -> askAddress(null)); }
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
        // the page closes what it has open (full-screen lyrics, the big visualizer); otherwise the app goes to the background and keeps playing
        web.evaluateJavascript("window.__prismCmd ? window.__prismCmd('back') : false", r -> {
            if ("true".equals(r)) return;
            if (playing) moveTaskToBack(true);
            else if (web.canGoBack()) web.goBack();
            else moveTaskToBack(true);
        });
    }

    @Override
    protected void onStart() { super.onStart(); web.onResume(); web.resumeTimers(); }

    @Override
    protected void onStop() {
        super.onStop();
        // with the screen off or in the background: the page keeps running while it streams (the next song, the PC follows); otherwise it rests
        if (!playing) { web.onPause(); web.pauseTimers(); }
    }

    @Override
    protected void onSaveInstanceState(Bundle out) { super.onSaveInstanceState(out); web.saveState(out); }

    @Override
    protected void onDestroy() {
        if (isFinishing()) PlaybackService.stop(this);
        web.destroy();
        super.onDestroy();
    }

    static Context app(Context c) { return c.getApplicationContext(); }
}
