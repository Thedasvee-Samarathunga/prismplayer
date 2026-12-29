package com.prism.remote;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.res.Configuration;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.text.TextUtils;
import android.util.SizeF;
import android.widget.RemoteViews;

import java.util.ArrayList;
import java.util.List;

/**
 * The lyrics widget: the line being sung in whatever plays on the phone (Spotify, Samsung Music, YouTube Music, Prism...), live, in Plus Jakarta Sans.
 * "..." when there is nothing to show (no lyrics, before the first line, an instrumental break, nothing playing).
 * Any text colour, alignment, background, shadow (per widget, WidgetConfigActivity). Fully resizable: the text is drawn to fit the widget's size.
 * The music is followed by NowPlayingService (it needs notification access, the only way Android shows another app's playback).
 */
public class LyricsWidget extends AppWidgetProvider {
    static final String DOTS = "...";

    // ------------------------------------------------------------------ settings, per widget
    static final class Style {
        int color = Color.WHITE, align = 1, background = 0;      // align: 0 start, 1 centre, 2 end; background: 0..90 (%)
        boolean shadow = true, stepPlain = false;
        static Style of(Context c, int id) {
            SharedPreferences p = c.getSharedPreferences("widgets", Context.MODE_PRIVATE);
            Style s = new Style();
            s.color = p.getInt(id + ".color", s.color); s.align = p.getInt(id + ".align", s.align); s.background = p.getInt(id + ".bg", s.background);
            s.shadow = p.getBoolean(id + ".shadow", s.shadow); s.stepPlain = p.getBoolean(id + ".step", s.stepPlain);
            return s;
        }
        void save(Context c, int id) {
            c.getSharedPreferences("widgets", Context.MODE_PRIVATE).edit().putInt(id + ".color", color).putInt(id + ".align", align).putInt(id + ".bg", background)
                    .putBoolean(id + ".shadow", shadow).putBoolean(id + ".step", stepPlain).apply();
        }
    }

    /** what a widget shows: lines around the one being sung (cur), or "..." */
    static final class View {
        final List<String> lines = new ArrayList<>(); int cur = 0; String hint = "";
        static View dots(String hint) { View v = new View(); v.lines.add(DOTS); v.hint = hint == null ? "" : hint; return v; }
    }

    @Override
    public void onUpdate(Context c, AppWidgetManager m, int[] ids) { refresh(c); }
    @Override
    public void onAppWidgetOptionsChanged(Context c, AppWidgetManager m, int id, Bundle o) { refresh(c); }     // resized: drawn again at the new size
    @Override
    public void onDeleted(Context c, int[] ids) {
        SharedPreferences.Editor e = c.getSharedPreferences("widgets", Context.MODE_PRIVATE).edit();
        for (int id : ids) for (String k : new String[] { "color", "align", "bg", "shadow", "step" }) e.remove(id + "." + k);
        e.apply();
    }

    static int[] ids(Context c) { return AppWidgetManager.getInstance(c).getAppWidgetIds(new ComponentName(c, LyricsWidget.class)); }

    /** draws every lyrics widget again (from what NowPlayingService knows, or "..." with a set-up hint when it cannot follow the music yet) */
    static void refresh(Context c) {
        NowPlayingService s = NowPlayingService.instance;
        if (s != null) { s.refresh(); return; }
        boolean access = NowPlayingService.hasAccess(c);
        show(c, null, access ? View.dots("") : View.dots("Tap to set up"));
    }

    /** onlyStyle: a View per style (null: the same view for all) */
    static void show(Context c, int[] only, View v) {
        AppWidgetManager m = AppWidgetManager.getInstance(c);
        for (int id : only != null ? only : ids(c)) {
            int[] px = sizePx(c, m, id);
            Bitmap bm = render(c, Style.of(c, id), v, px[0], px[1], px[2] / 100f);
            RemoteViews rv = new RemoteViews(c.getPackageName(), R.layout.widget_lyrics);
            rv.setImageViewBitmap(R.id.lyrics_image, bm);
            rv.setContentDescription(R.id.lyrics_image, v.lines.isEmpty() ? DOTS : v.lines.get(v.cur));
            Intent edit = new Intent(c, WidgetConfigActivity.class).putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            rv.setOnClickPendingIntent(R.id.lyrics_root, PendingIntent.getActivity(c, id, edit, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
            try { m.updateAppWidget(id, rv); } catch (Exception ignored) { }
        }
    }

    /** the widget's size now, in pixels (the size for the current orientation), and the scale used (x100) */
    static int[] sizePx(Context c, AppWidgetManager m, int id) {
        Bundle o = m.getAppWidgetOptions(id);
        boolean portrait = c.getResources().getConfiguration().orientation != Configuration.ORIENTATION_LANDSCAPE;
        float wDp = 0, hDp = 0;
        if (Build.VERSION.SDK_INT >= 31) {
            ArrayList<SizeF> sizes = o.getParcelableArrayList(AppWidgetManager.OPTION_APPWIDGET_SIZES);
            if (sizes != null && !sizes.isEmpty()) {
                SizeF pick = sizes.get(0);
                for (SizeF s : sizes) if (portrait ? s.getWidth() < pick.getWidth() : s.getWidth() > pick.getWidth()) pick = s;
                wDp = pick.getWidth(); hDp = pick.getHeight();
            }
        }
        if (wDp <= 0 || hDp <= 0) {
            wDp = o.getInt(portrait ? AppWidgetManager.OPTION_APPWIDGET_MIN_WIDTH : AppWidgetManager.OPTION_APPWIDGET_MAX_WIDTH, 250);
            hDp = o.getInt(portrait ? AppWidgetManager.OPTION_APPWIDGET_MAX_HEIGHT : AppWidgetManager.OPTION_APPWIDGET_MIN_HEIGHT, 110);
        }
        float density = c.getResources().getDisplayMetrics().density;
        float scale = Math.min(density, 2.5f);                    // sharp enough, and well inside what a widget update may carry
        while (wDp * scale * hDp * scale > 1_700_000 && scale > 1f) scale -= 0.25f;
        return new int[] { Math.max(40, Math.round(wDp * scale)), Math.max(30, Math.round(hDp * scale)), Math.round(scale * 100) };
    }

    // ------------------------------------------------------------------ drawing
    private static Typeface bold, semi;
    static Typeface font(Context c, boolean strong) {
        if (bold == null) {
            try {
                bold = Typeface.createFromAsset(c.getAssets(), "fonts/PlusJakartaSans-Bold.ttf");
                semi = Typeface.createFromAsset(c.getAssets(), "fonts/PlusJakartaSans-SemiBold.ttf");
            } catch (Exception e) { bold = Typeface.DEFAULT_BOLD; semi = Typeface.DEFAULT; }
        }
        return strong ? bold : semi;
    }

    static boolean light(int color) { return (0.299 * Color.red(color) + 0.587 * Color.green(color) + 0.114 * Color.blue(color)) > 140; }

    /**
     * The widget's picture: the line being sung, large and bold, sized to fit; when there is room, the next lines below (dimmer) and the previous
     * one above (dimmest). dp = pixels per dp in this picture.
     */
    static Bitmap render(Context c, Style st, View v, int w, int h, float dp) {
        Bitmap bm = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        Canvas cv = new Canvas(bm);
        boolean lightText = light(st.color);
        if (st.background > 0) {
            Paint bg = new Paint(Paint.ANTI_ALIAS_FLAG);
            bg.setColor(lightText ? Color.BLACK : Color.WHITE);
            bg.setAlpha(Math.round(st.background * 2.55f));
            float r = Math.min(24 * dp, Math.min(w, h) / 2f);
            cv.drawRoundRect(new RectF(0, 0, w, h), r, r, bg);
        }
        float pad = Math.max(8 * dp, Math.min(16 * dp, Math.min(w, h) * 0.1f));
        int aw = Math.max(10, Math.round(w - 2 * pad));
        float ah = h - 2 * pad, hDp = h / dp;
        Layout.Alignment al = st.align == 0 ? Layout.Alignment.ALIGN_NORMAL : st.align == 2 ? Layout.Alignment.ALIGN_OPPOSITE : Layout.Alignment.ALIGN_CENTER;

        // how much context fits: a thin widget shows only the line, taller ones the next line(s), tall ones the previous one too
        int after = hDp < 90 ? 0 : hDp < 170 ? 1 : hDp < 260 ? 2 : 3;
        boolean before = hDp >= 170;
        String curText = v.lines.isEmpty() ? DOTS : v.lines.get(v.cur);
        float share = after == 0 ? 1f : after == 1 ? 0.6f : 0.42f;
        float size = Math.min(ah * (after == 0 ? 0.5f : after == 1 ? 0.3f : 0.2f), aw * 0.11f);
        size = Math.max(11 * dp, Math.min(size, 46 * dp));
        TextPaint big = paint(c, st, true, size, lightText, dp);
        StaticLayout cur = layout(curText, big, aw, al, 4);
        while ((cur.getHeight() > ah * share || cur.getLineCount() > 3) && size > 10 * dp) {      // shrink until the line fits its share
            size *= 0.92f; big = paint(c, st, true, size, lightText, dp); cur = layout(curText, big, aw, al, 4);
        }
        TextPaint small = paint(c, st, false, size * 0.74f, lightText, dp);
        float gap = size * 0.42f;

        // where the sung line sits: in the middle of a thin widget, a little above the middle when lines follow it
        float top;
        if (after == 0) top = pad + (ah - cur.getHeight()) / 2f;
        else top = pad + Math.max(0, Math.min((before ? ah * 0.40f : ah * 0.26f) - cur.getHeight() / 2f, ah - cur.getHeight()));
        cv.save(); cv.clipRect(0, pad * 0.5f, w, h - pad * 0.5f);
        cv.save(); cv.translate(pad, top); cur.draw(cv); cv.restore();
        // the next lines, dimmer and dimmer, as many as fit
        float y = top + cur.getHeight() + gap;
        int shown = 0;
        for (int i = v.cur + 1; i < v.lines.size() && shown < after; i++) {
            String t = v.lines.get(i);
            if (t.isEmpty() || t.equals(DOTS)) continue;
            StaticLayout l = layout(t, small, aw, al, 2);
            if (y + l.getHeight() > h - pad * 0.5f + l.getHeight() * 0.4f) break;
            small.setAlpha(shown == 0 ? 120 : shown == 1 ? 80 : 55);
            cv.save(); cv.translate(pad, y); l.draw(cv); cv.restore();
            y += l.getHeight() + gap * 0.7f; shown++;
        }
        // the line before, above (dimmest)
        if (before) for (int i = v.cur - 1; i >= 0; i--) {
            String t = v.lines.get(i);
            if (t.isEmpty() || t.equals(DOTS)) continue;
            StaticLayout l = layout(t, small, aw, al, 2);
            float py = top - gap - l.getHeight();
            if (py + l.getHeight() * 0.5f < pad * 0.5f) break;
            small.setAlpha(65);
            cv.save(); cv.translate(pad, py); l.draw(cv); cv.restore();
            break;
        }
        cv.restore();
        // the set-up hint (first use, before notification access)
        if (!v.hint.isEmpty()) {
            TextPaint hp = paint(c, st, false, Math.max(10 * dp, Math.min(13 * dp, size * 0.5f)), lightText, dp);
            hp.setAlpha(170);
            StaticLayout l = layout(v.hint, hp, aw, al, 1);
            cv.save(); cv.translate(pad, Math.min(h - pad - l.getHeight(), top + cur.getHeight() + gap * 0.5f)); l.draw(cv); cv.restore();
        }
        return bm;
    }

    private static TextPaint paint(Context c, Style st, boolean strong, float size, boolean lightText, float dp) {
        TextPaint p = new TextPaint(Paint.ANTI_ALIAS_FLAG | Paint.SUBPIXEL_TEXT_FLAG);
        p.setTypeface(font(c, strong));
        p.setTextSize(size);
        p.setColor(st.color);
        if (st.shadow) p.setShadowLayer(Math.max(2f, 3 * dp), 0, dp, lightText ? 0x8C000000 : 0x8CFFFFFF);
        return p;
    }
    private static StaticLayout layout(String text, TextPaint p, int width, Layout.Alignment al, int maxLines) {
        return StaticLayout.Builder.obtain(text, 0, text.length(), p, width).setAlignment(al).setLineSpacing(0, 1.04f).setIncludePad(false)
                .setMaxLines(maxLines).setEllipsize(TextUtils.TruncateAt.END).build();
    }
}
