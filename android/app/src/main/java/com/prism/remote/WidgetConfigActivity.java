package com.prism.remote;

import android.app.Activity;
import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.text.Editable;
import android.text.InputType;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.CompoundButton;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;

import java.util.Locale;

/** The lyrics widget's settings: its text colour (any colour), alignment, background, shadow, unsynced lyrics; and notification access, once. */
public class WidgetConfigActivity extends Activity {
    private int id = AppWidgetManager.INVALID_APPWIDGET_ID;
    private LyricsWidget.Style st;
    private ImageView preview;
    private TextView access;
    private Button allow, appInfo;
    private SeekBar hue, sat, val;
    private EditText hex;
    private boolean syncing;
    private final Button[] aligns = new Button[3];

    private static final int[] PRESETS = { 0xFFFFFFFF, 0xFF000000, 0xFFFF6B9D, 0xFFFFD166, 0xFF7BDFF2, 0xFF95E06C, 0xFFC3A6FF, 0xFFFF8A65, 0xFFB0B0B0, 0xFF1E3A8A };

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        setResult(RESULT_CANCELED);
        Bundle ex = getIntent().getExtras();
        if (ex != null) id = ex.getInt(AppWidgetManager.EXTRA_APPWIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID);
        if (id == AppWidgetManager.INVALID_APPWIDGET_ID) { finish(); return; }
        st = LyricsWidget.Style.of(this, id);
        getWindow().setStatusBarColor(0xFF121212); getWindow().setNavigationBarColor(0xFF121212);

        LinearLayout col = new LinearLayout(this);
        col.setOrientation(LinearLayout.VERTICAL);
        col.setPadding(dp(20), dp(22), dp(20), dp(28));
        ScrollView sv = new ScrollView(this);
        sv.setBackgroundColor(0xFF121212);
        sv.addView(col);
        setContentView(sv);

        col.addView(text("Lyrics widget", 24, true, 0xFFFFFFFF));
        col.addView(text("The line being sung in whatever plays on this phone (Spotify, Samsung Music, YouTube Music, Prism...), live. \"...\" when there are no lyrics.", 14, false, 0xFFB8B8B8));

        // notification access: the only way Android lets an app see another app's music
        LinearLayout card = box();
        access = text("", 14, false, 0xFFE8E8E8);
        card.addView(access);
        LinearLayout row = new LinearLayout(this);
        allow = button("Allow access", v -> openAccess());
        appInfo = button("Open App info", v -> startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()))));
        row.addView(allow); row.addView(appInfo);
        card.addView(row);
        col.addView(card);

        // the preview, over a wallpaper-like background
        FrameLayout pv = new FrameLayout(this);
        GradientDrawable wall = new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { 0xFF3A1C71, 0xFFD76D77, 0xFFFFAF7B });
        wall.setCornerRadius(dp(18));
        pv.setBackground(wall);
        preview = new ImageView(this);
        pv.addView(preview, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(170)));
        LinearLayout.LayoutParams pl = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(170));
        pl.topMargin = dp(16);
        col.addView(pv, pl);

        // colour: presets, then any colour (hue / saturation / brightness, or a hex code)
        col.addView(label("Text colour"));
        HorizontalScrollView hs = new HorizontalScrollView(this);
        hs.setHorizontalScrollBarEnabled(false);
        LinearLayout sw = new LinearLayout(this);
        for (int c : PRESETS) {
            View dot = new View(this);
            GradientDrawable g = new GradientDrawable(); g.setShape(GradientDrawable.OVAL); g.setColor(c); g.setStroke(dp(2), 0x55FFFFFF);
            dot.setBackground(g);
            dot.setContentDescription(String.format(Locale.ROOT, "Colour #%06X", c & 0xFFFFFF));
            dot.setOnClickListener(v -> setColor(c));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(dp(40), dp(40)); lp.rightMargin = dp(10);
            sw.addView(dot, lp);
        }
        hs.addView(sw);
        col.addView(hs);
        hue = slider("Hue", 360, col); sat = slider("Saturation", 100, col); val = slider("Brightness", 100, col);
        GradientDrawable rainbow = new GradientDrawable(GradientDrawable.Orientation.LEFT_RIGHT, new int[] { 0xFFFF0000, 0xFFFFFF00, 0xFF00FF00, 0xFF00FFFF, 0xFF0000FF, 0xFFFF00FF, 0xFFFF0000 });
        rainbow.setCornerRadius(dp(6));
        hue.setProgressDrawable(rainbow);
        hex = new EditText(this);
        hex.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        hex.setTextColor(0xFFFFFFFF); hex.setHintTextColor(0xFF777777); hex.setHint("#FFFFFF");
        hex.setSingleLine(true);
        hex.addTextChangedListener(new TextWatcher() {
            public void beforeTextChanged(CharSequence s, int a, int b2, int c) { }
            public void onTextChanged(CharSequence s, int a, int b2, int c) { }
            public void afterTextChanged(Editable e) {
                if (syncing) return;
                String t = e.toString().trim();
                if (!t.startsWith("#")) t = "#" + t;
                if (t.matches("#[0-9a-fA-F]{6}")) { try { st.color = Color.parseColor(t); syncSliders(); redraw(); } catch (Exception ignored) { } }
            }
        });
        col.addView(hex);

        // alignment
        col.addView(label("Alignment"));
        LinearLayout ar = new LinearLayout(this);
        String[] names = { "Left", "Centre", "Right" };
        for (int i = 0; i < 3; i++) {
            final int k = i;
            aligns[i] = button(names[i], v -> { st.align = k; paintAligns(); redraw(); });
            ar.addView(aligns[i], new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        }
        col.addView(ar);

        // background, shadow, unsynced lyrics
        col.addView(label("Background behind the text"));
        SeekBar bg = new SeekBar(this);
        bg.setMax(90); bg.setProgress(st.background);
        bg.setOnSeekBarChangeListener(new Seek(p -> { st.background = p; redraw(); }));
        col.addView(bg);
        col.addView(toggle("Soft shadow (readable on any wallpaper)", st.shadow, (v, on) -> { st.shadow = on; redraw(); }));
        col.addView(toggle("Songs with only unsynced lyrics: step through them during the song (off: show \"...\")", st.stepPlain, (v, on) -> st.stepPlain = on));

        Button save = button("Save", v -> save());
        LinearLayout.LayoutParams sl = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(54)); sl.topMargin = dp(22);
        save.setBackground(round(0xFFFF6B9D)); save.setTextColor(0xFF1A0A12);
        col.addView(save, sl);

        syncSliders(); paintAligns();
        preview.post(this::redraw);
    }

    @Override
    protected void onResume() {
        super.onResume();
        NowPlayingService.ensureConnected(this);
        boolean ok = NowPlayingService.hasAccess(this);
        access.setText(ok ? "Following the music on this phone. Tap the widget any time to change it."
                : "To see what plays in other apps, Prism needs notification access (Android's only way; Prism reads no notifications).\n\n"
                + "If Android says the setting is restricted (apps installed outside the Play Store): Open App info, tap ⋮ at the top right, "
                + "choose \"Allow restricted settings\", then Allow access again.");
        allow.setVisibility(ok ? View.GONE : View.VISIBLE);
        appInfo.setVisibility(ok ? View.GONE : View.VISIBLE);
    }

    private void openAccess() {
        Intent i;
        if (Build.VERSION.SDK_INT >= 30) {
            i = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
                    .putExtra(Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME, new ComponentName(this, NowPlayingService.class).flattenToString());
        } else i = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
        try { startActivity(i); } catch (Exception e) { startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)); }
    }

    private void save() {
        st.save(this, id);
        LyricsWidget.refresh(this);
        setResult(RESULT_OK, new Intent().putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id));
        finish();
    }

    private void setColor(int c) { st.color = c | 0xFF000000; syncSliders(); redraw(); }
    private void syncSliders() {
        syncing = true;
        float[] hsv = new float[3];
        Color.colorToHSV(st.color, hsv);
        hue.setProgress(Math.round(hsv[0])); sat.setProgress(Math.round(hsv[1] * 100)); val.setProgress(Math.round(hsv[2] * 100));
        hex.setText(String.format(Locale.ROOT, "#%06X", st.color & 0xFFFFFF));
        syncing = false;
    }
    private void fromSliders() {
        if (syncing) return;
        st.color = Color.HSVToColor(new float[] { hue.getProgress(), sat.getProgress() / 100f, val.getProgress() / 100f });
        syncing = true; hex.setText(String.format(Locale.ROOT, "#%06X", st.color & 0xFFFFFF)); syncing = false;
        redraw();
    }

    private void redraw() {
        int w = preview.getWidth(), h = preview.getHeight();
        if (w <= 0 || h <= 0) return;
        LyricsWidget.View v = new LyricsWidget.View();
        v.lines.add("Lanterns on the water"); v.lines.add("Paper moon above the bay"); v.lines.add("Every light a little promise"); v.lines.add("Every promise finds its way");
        v.cur = 1;
        preview.setImageBitmap(LyricsWidget.render(this, st, v, w, h, getResources().getDisplayMetrics().density));
    }
    private void paintAligns() { for (int i = 0; i < 3; i++) { aligns[i].setBackground(round(i == st.align ? 0xFFFF6B9D : 0xFF2A2A2A)); aligns[i].setTextColor(i == st.align ? 0xFF1A0A12 : 0xFFE8E8E8); } }

    // ------------------------------------------------------------------ small builders
    private int dp(int v) { return Math.round(v * getResources().getDisplayMetrics().density); }
    private TextView text(String s, int sp, boolean bold, int color) {
        TextView t = new TextView(this);
        t.setText(s); t.setTextSize(sp); t.setTextColor(color); t.setLineSpacing(0, 1.15f);
        t.setTypeface(LyricsWidget.font(this, bold));
        t.setPadding(0, dp(4), 0, dp(4));
        return t;
    }
    private TextView label(String s) { TextView t = text(s, 15, true, 0xFFFFFFFF); t.setPadding(0, dp(20), 0, dp(6)); return t; }
    private LinearLayout box() {
        LinearLayout l = new LinearLayout(this);
        l.setOrientation(LinearLayout.VERTICAL);
        l.setPadding(dp(14), dp(10), dp(14), dp(12));
        l.setBackground(round(0xFF1E1E1E));
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(16);
        l.setLayoutParams(lp);
        return l;
    }
    private GradientDrawable round(int c) { GradientDrawable g = new GradientDrawable(); g.setColor(c); g.setCornerRadius(dp(12)); return g; }
    private Button button(String s, View.OnClickListener l) {
        Button b = new Button(this);
        b.setText(s); b.setAllCaps(false); b.setTextColor(0xFFE8E8E8); b.setBackground(round(0xFF2A2A2A));
        b.setTypeface(LyricsWidget.font(this, true));
        b.setOnClickListener(l);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, dp(46));
        lp.setMargins(0, dp(8), dp(8), 0);
        b.setLayoutParams(lp);
        b.setPadding(dp(16), 0, dp(16), 0);
        return b;
    }
    private SeekBar slider(String name, int max, LinearLayout col) {
        TextView t = text(name, 13, false, 0xFFB8B8B8);
        col.addView(t);
        SeekBar s = new SeekBar(this);
        s.setMax(max);
        s.setContentDescription(name);
        s.setOnSeekBarChangeListener(new Seek(p -> fromSliders()));
        col.addView(s);
        return s;
    }
    private Switch toggle(String s, boolean on, CompoundButton.OnCheckedChangeListener l) {
        Switch w = new Switch(this);
        w.setText(s); w.setTextColor(0xFFE8E8E8); w.setTextSize(14); w.setChecked(on);
        w.setPadding(0, dp(14), 0, dp(4));
        w.setGravity(Gravity.CENTER_VERTICAL);
        w.setOnCheckedChangeListener(l);
        return w;
    }
    private interface IntCb { void on(int p); }
    private static final class Seek implements SeekBar.OnSeekBarChangeListener {
        private final IntCb cb; Seek(IntCb cb) { this.cb = cb; }
        public void onProgressChanged(SeekBar s, int p, boolean user) { if (user) cb.on(p); }
        public void onStartTrackingTouch(SeekBar s) { }
        public void onStopTrackingTouch(SeekBar s) { }
    }
}
