package com.prism.remote;

import java.text.Normalizer;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import org.json.JSONArray;
import org.json.JSONObject;

/** Lyrics for the widget: timed lines (synced) or plain lines, as Prism's desktop lyrics engine (src/server/lyrics.js) reads them. */
final class Lyrics {
    static final class Line {
        final long ms; final String text;
        Line(long ms, String text) { this.ms = ms; this.text = text; }
    }

    final List<Line> lines;
    final boolean synced, instrumental;
    final String source;

    Lyrics(List<Line> lines, boolean synced, boolean instrumental, String source) {
        this.lines = lines; this.synced = synced; this.instrumental = instrumental; this.source = source == null ? "" : source;
    }
    static Lyrics instrumental(String source) { return new Lyrics(new ArrayList<>(), false, true, source); }
    boolean hasText() { for (Line l : lines) if (!l.text.isEmpty()) return true; return false; }

    /** the line at this moment: its index, or -1 before the first line */
    int indexAt(long posMs) {
        int lo = 0, hi = lines.size() - 1, at = -1;
        while (lo <= hi) { int mid = (lo + hi) >>> 1; if (lines.get(mid).ms <= posMs) { at = mid; lo = mid + 1; } else hi = mid - 1; }
        return at;
    }

    // ------------------------------------------------------------------ LRC
    private static final Pattern TS = Pattern.compile("\\[(\\d{1,3}):(\\d{1,2})(?:[.:](\\d{1,3}))?\\]");
    private static final Pattern WORD_TS = Pattern.compile("<\\d{1,3}:\\d{1,2}(?:[.:]\\d{1,3})?>");
    private static final Pattern META = Pattern.compile("^\\[([a-zA-Z#]+):(.*)\\]\\s*$");

    private static long stamp(Matcher m) {
        long min = Long.parseLong(m.group(1)), sec = Long.parseLong(m.group(2));
        String f = m.group(3);
        long frac = 0;
        if (f != null) { frac = Long.parseLong(f); frac = f.length() == 1 ? frac * 100 : f.length() == 2 ? frac * 10 : frac; }
        return (min * 60 + sec) * 1000 + frac;
    }

    /** LRC text -> synced lines (several stamps on one line, [offset:], word stamps removed); no stamps -> plain lines */
    static Lyrics parse(String text, String source) {
        if (text == null) return null;
        String[] raw = text.replace("\r\n", "\n").replace('\r', '\n').split("\n");
        List<long[]> order = new ArrayList<>();
        List<Line> stamped = new ArrayList<>(), loose = new ArrayList<>();
        long offset = 0;
        for (String line0 : raw) {
            String line = line0.replace("\ufeff", "").replaceAll("\\s+$", "");
            if (line.trim().isEmpty()) continue;
            Matcher mm = META.matcher(line);
            if (mm.matches() && !Character.isDigit(mm.group(1).charAt(0))) {
                if (mm.group(1).equalsIgnoreCase("offset")) { try { offset = Long.parseLong(mm.group(2).trim()); } catch (Exception ignored) { } }
                continue;
            }
            Matcher m = TS.matcher(line);
            List<Long> times = new ArrayList<>();
            int last = 0;
            while (m.find() && m.start() == last) { times.add(stamp(m)); last = m.end(); }
            if (!times.isEmpty()) {
                String body = clean(WORD_TS.matcher(line.substring(last)).replaceAll(""));
                for (long t : times) stamped.add(new Line(t, body));
            } else loose.add(new Line(-1, clean(WORD_TS.matcher(line).replaceAll(""))));
        }
        if (!stamped.isEmpty()) {
            final long shift = offset;
            List<Line> out = new ArrayList<>();
            for (Line l : stamped) out.add(new Line(Math.max(0, l.ms - shift), l.text));
            Collections.sort(out, (a, b) -> Long.compare(a.ms, b.ms));       // stable: lines with the same time keep their order
            List<Line> tidy = new ArrayList<>();
            for (Line l : out) if (!(l.text.isEmpty() && !tidy.isEmpty() && tidy.get(tidy.size() - 1).text.isEmpty())) tidy.add(l);
            return new Lyrics(tidy, true, false, source);
        }
        return plain(text, source);
    }

    static Lyrics plain(String text, String source) {
        if (text == null) return null;
        List<Line> out = new ArrayList<>();
        for (String l : text.replace("\r\n", "\n").split("\n")) {
            String t = clean(l);
            if (t.isEmpty() && (out.isEmpty() || out.get(out.size() - 1).text.isEmpty())) continue;
            out.add(new Line(-1, t));
        }
        while (!out.isEmpty() && out.get(out.size() - 1).text.isEmpty()) out.remove(out.size() - 1);
        return new Lyrics(out, false, false, source);
    }

    /** HTML characters, zero-width junk and runs of spaces, as the desktop's tidy() */
    static String clean(String s) {
        return decode(s).replaceAll("[\u200b\u200c\u200d\ufeff]", "").replaceAll("[ \\t\u00a0]+", " ").trim();
    }
    static String decode(String s) {
        if (s == null || s.indexOf('&') < 0) return s == null ? "" : s;
        Matcher m = Pattern.compile("&(#x[0-9a-fA-F]+|#\\d+|lt|gt|amp|quot|apos|nbsp);").matcher(s);
        StringBuffer b = new StringBuffer();
        while (m.find()) {
            String e = m.group(1).toLowerCase(Locale.ROOT), r;
            switch (e) {
                case "lt": r = "<"; break; case "gt": r = ">"; break; case "amp": r = "&"; break;
                case "quot": r = "\""; break; case "apos": r = "'"; break; case "nbsp": r = " "; break;
                default:
                    try { r = new String(Character.toChars(e.startsWith("#x") ? Integer.parseInt(e.substring(2), 16) : Integer.parseInt(e.substring(1)))); }
                    catch (Exception x) { r = m.group(0); }
            }
            m.appendReplacement(b, Matcher.quoteReplacement(r));
        }
        m.appendTail(b);
        return b.toString();
    }

    // ------------------------------------------------------------------ matching a search hit to the song (as the desktop's scoreHit)
    static String norm(String x) {
        if (x == null) return "";
        String s = x.toLowerCase(Locale.ROOT).replaceAll("[(\\[（【][^)\\]）】]*[)\\]）】]", " ");
        s = Normalizer.normalize(s, Normalizer.Form.NFC);
        return s.replaceAll("[^\\p{L}\\p{N}]+", " ").trim();
    }
    /** 0 = not this song. The title must match; the artist and the length sharpen it. */
    static int score(String name, List<String> artists, double seconds, String title, String artist, double duration) {
        String want = norm(title), got = norm(name);
        if (want.isEmpty() || got.isEmpty()) return 0;
        int sc = got.equals(want) ? 10 : ((got.contains(want) || want.contains(got)) && Math.min(got.length(), want.length()) >= 3) ? 5 : 0;
        if (sc == 0) return 0;
        String a = norm(artist);
        List<String> names = new ArrayList<>();
        if (artists != null) for (String n : artists) { String k = norm(n); if (!k.isEmpty()) names.add(k); }
        if (!a.isEmpty() && !names.isEmpty()) {
            boolean hit = false;
            for (String n : names) {
                if (n.equals(a) || n.contains(a) || a.contains(n)) { hit = true; break; }
                for (String w : a.split(" ")) if (w.length() > 2 && (" " + n + " ").contains(" " + w + " ")) { hit = true; break; }
                if (hit) break;
            }
            if (!hit) return 0;
            sc += 4;
        }
        if (duration > 0 && seconds > 0) { double d = Math.abs(duration - seconds); if (d > 6) return 0; sc += d <= 2 ? 3 : 1; }
        return sc;
    }

    // ------------------------------------------------------------------ cache form
    JSONObject toJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("synced", synced); o.put("instrumental", instrumental); o.put("source", source);
            JSONArray a = new JSONArray();
            for (Line l : lines) a.put(new JSONArray().put(l.ms).put(l.text));
            o.put("lines", a);
        } catch (Exception ignored) { }
        return o;
    }
    static Lyrics fromJson(JSONObject o) {
        if (o == null) return null;
        List<Line> ls = new ArrayList<>();
        JSONArray a = o.optJSONArray("lines");
        if (a != null) for (int i = 0; i < a.length(); i++) { JSONArray l = a.optJSONArray(i); if (l != null) ls.add(new Line(l.optLong(0, -1), l.optString(1, ""))); }
        return new Lyrics(ls, o.optBoolean("synced"), o.optBoolean("instrumental"), o.optString("source"));
    }
}
