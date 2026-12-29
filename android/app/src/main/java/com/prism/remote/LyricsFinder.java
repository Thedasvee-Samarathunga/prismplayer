package com.prism.remote;

import android.content.Context;
import android.content.SharedPreferences;
import android.net.Uri;
import android.util.Base64;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Finds lyrics for whatever plays on the phone, with the providers of Prism's desktop lyrics engine, in its order:
 * LRCLIB, NetEase, QQ Music, Musixmatch, then Genius (plain lyrics only), stopping at the first synced answer.
 * Prism on the PC (when the app knows it) is asked at the same time: a song in your library comes with your own .lrc / tags / timing.
 * Answers are cached on the phone (a miss is asked again after a day).
 */
final class LyricsFinder {
    static final String UA = "Prism Remote/2.4 (Android lyrics widget; https://github.com/Thedasvee-Samarathunga/prismplayer)";
    static final String BROWSER = "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36";
    private static final long MISS_TTL = 24 * 3600 * 1000L;

    private final Context ctx;
    private final File dir;
    private final ExecutorService pool = Executors.newFixedThreadPool(2);
    private String mxmToken;

    LyricsFinder(Context c) {
        ctx = c.getApplicationContext();
        dir = new File(ctx.getCacheDir(), "lyrics");
        dir.mkdirs();
    }

    static final class Song {
        final String title, artist, album; final double duration;       // seconds (0: unknown)
        Song(String title, String artist, String album, double duration) { this.title = title == null ? "" : title.trim(); this.artist = artist == null ? "" : artist.trim(); this.album = album == null ? "" : album.trim(); this.duration = duration; }
        String key() { return Lyrics.norm(artist) + "|" + Lyrics.norm(title) + "|" + Math.round(duration); }
        String search() { return (title + " " + artist).trim(); }
    }

    /** null: no lyrics anywhere (or offline); runs on a background thread */
    Lyrics find(Song s) {
        if (s.title.isEmpty()) return null;
        File f = new File(dir, hash(s.key()) + ".json");
        try {
            if (f.exists()) {
                JSONObject o = new JSONObject(new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8));
                if (!o.optBoolean("miss")) return Lyrics.fromJson(o.optJSONObject("lyrics"));
                if (System.currentTimeMillis() - o.optLong("at") < MISS_TTL) return null;
            }
        } catch (Exception ignored) { }
        boolean[] failed = { false };
        Lyrics r = lookup(s, failed);
        try {
            JSONObject o = new JSONObject().put("at", System.currentTimeMillis());
            if (r != null) o.put("lyrics", r.toJson()); else o.put("miss", true);
            if (r != null || !failed[0]) try (FileOutputStream out = new FileOutputStream(f)) { out.write(o.toString().getBytes(StandardCharsets.UTF_8)); }
            trim();
        } catch (Exception ignored) { }
        return r;
    }

    private Lyrics lookup(Song s, boolean[] failed) {
        Future<Lyrics> pc = pool.submit(() -> fromPc(s));                // Prism on the PC, in parallel (it may be off or away)
        Lyrics plain = null;
        // the PC first when it answers at once with a song from the library (your own .lrc, tags, timing)
        Lyrics mine = waitFor(pc, 1500);
        if (mine != null && mine.synced && mine.source.matches("(?i).*(lrc file|embedded|added by you).*")) return mine;
        String[] order = { "lrclib", "netease", "qq", "musixmatch" };
        for (String k : order) {
            Lyrics r = null;
            try {
                switch (k) {
                    case "lrclib": r = lrclib(s); break;
                    case "netease": r = netease(s); break;
                    case "qq": r = qq(s); break;
                    default: r = musixmatch(s);
                }
            } catch (Exception e) { failed[0] = true; }
            if (r == null) continue;
            if (r.instrumental || (r.synced && r.hasText())) return r;
            if (plain == null && r.hasText()) plain = r;
        }
        Lyrics fromPc = mine != null ? mine : waitFor(pc, 4000);
        if (fromPc != null && (fromPc.synced || fromPc.instrumental)) return fromPc;
        if (plain == null && fromPc != null && fromPc.hasText()) plain = fromPc;
        if (plain == null) { try { plain = genius(s); } catch (Exception e) { failed[0] = true; } }
        return plain;
    }

    private static Lyrics waitFor(Future<Lyrics> f, long ms) {
        try { return f.get(ms, TimeUnit.MILLISECONDS); } catch (Exception e) { return null; }
    }

    // ------------------------------------------------------------------ Prism on the PC (/r/lyricsfor: the library first, then its online sources)
    private Lyrics fromPc(Song s) {
        SharedPreferences p = ctx.getSharedPreferences("prism", Context.MODE_PRIVATE);
        String base = p.getString("pc_base", null), tok = p.getString("pc_token", null);
        if (base == null || tok == null) return null;
        try {
            String u = base.replaceAll("/+$", "") + "/r/lyricsfor?title=" + enc(s.title) + "&artist=" + enc(s.artist) + "&album=" + enc(s.album)
                    + "&duration=" + Math.round(s.duration) + "&t=" + enc(tok);
            Http r = get(u, null, 2500, 12000);
            if (r.status != 200) return null;
            JSONObject o = new JSONObject(r.text);
            if (!o.optBoolean("found")) return null;
            if (o.optBoolean("instrumental")) return Lyrics.instrumental("Prism (PC)");
            JSONArray ls = o.optJSONArray("lines");
            if (ls == null) return null;
            List<Lyrics.Line> out = new ArrayList<>();
            boolean synced = o.optBoolean("synced");
            for (int i = 0; i < ls.length(); i++) {
                JSONObject l = ls.optJSONObject(i);
                if (l == null) continue;
                out.add(new Lyrics.Line(synced && !l.isNull("t") ? Math.round(l.optDouble("t") * 1000) : -1, l.optString("text", "")));
            }
            return new Lyrics(out, synced, false, o.optString("source", "Prism (PC)"));
        } catch (Exception e) { return null; }
    }

    // ------------------------------------------------------------------ LRCLIB: the exact signature first, then a search with the length checked
    private Lyrics lrclib(Song s) throws Exception {
        String q = "track_name=" + enc(s.title) + "&artist_name=" + enc(s.artist) + (s.album.isEmpty() ? "" : "&album_name=" + enc(s.album))
                + (s.duration > 0 ? "&duration=" + Math.round(s.duration) : "");
        Http exact = get("https://lrclib.net/api/get?" + q, lrclibHeaders(), 6000, 9000);
        if (exact.status == 200) { Lyrics r = fromRecord(new JSONObject(exact.text)); if (r != null) return r; }
        else if (exact.status != 404) throw new Exception("LRCLIB " + exact.status);
        Http found = get("https://lrclib.net/api/search?track_name=" + enc(s.title) + "&artist_name=" + enc(s.artist), lrclibHeaders(), 6000, 9000);
        if (found.status == 404) return null;
        if (found.status != 200) throw new Exception("LRCLIB " + found.status);
        JSONArray a = new JSONArray(found.text);
        Lyrics plain = null;
        for (int pass = 0; pass < 2; pass++) for (int i = 0; i < a.length(); i++) {
            JSONObject rec = a.optJSONObject(i);
            if (rec == null || (s.duration > 0 && rec.optDouble("duration", 0) > 0 && Math.abs(rec.optDouble("duration") - s.duration) > 3)) continue;
            if (pass == 0 && rec.isNull("syncedLyrics") && !rec.optBoolean("instrumental")) continue;      // synced records first
            Lyrics r = fromRecord(rec);
            if (r == null) continue;
            if (r.synced || r.instrumental) return r;
            if (plain == null) plain = r;
        }
        return plain;
    }
    private static String[][] lrclibHeaders() { return new String[][] { { "User-Agent", UA }, { "Lrclib-Client", UA } }; }
    private static Lyrics fromRecord(JSONObject rec) {
        if (rec.optBoolean("instrumental")) return Lyrics.instrumental("LRCLIB");
        String sy = rec.isNull("syncedLyrics") ? "" : rec.optString("syncedLyrics", "");
        if (!sy.trim().isEmpty()) { Lyrics r = Lyrics.parse(sy, "LRCLIB"); if (r != null && r.synced && r.hasText()) return r; }
        String pl = rec.isNull("plainLyrics") ? "" : rec.optString("plainLyrics", "");
        if (!pl.trim().isEmpty()) return Lyrics.plain(pl, "LRCLIB");
        return null;
    }

    // ------------------------------------------------------------------ NetEase Cloud Music: search "title artist", the best fitting song's LRC
    private Lyrics netease(Song s) throws Exception {
        String[][] h = { { "User-Agent", BROWSER }, { "Referer", "https://music.163.com/" }, { "Cookie", "appver=2.0.2; os=pc" } };
        String params = "s=" + enc(s.search()) + "&type=1&limit=12&offset=0&total=true";
        Http res = get("https://music.163.com/api/search/get?" + params, h, 6000, 9000);
        JSONObject j = json(res.text);
        JSONArray songs = j != null && j.optJSONObject("result") != null ? j.optJSONObject("result").optJSONArray("songs") : null;
        if (songs == null) {
            res = post("https://music.163.com/api/search/get/web?csrf_token=", params, h);
            j = json(res.text);
            songs = j != null && j.optJSONObject("result") != null ? j.optJSONObject("result").optJSONArray("songs") : null;
        }
        if (res.status != 200 || j == null) throw new Exception("NetEase " + res.status);
        if (songs == null) return null;
        List<long[]> ranked = new ArrayList<>();                            // [score, id]
        for (int i = 0; i < songs.length(); i++) {
            JSONObject so = songs.optJSONObject(i);
            if (so == null) continue;
            JSONArray ar = so.has("artists") ? so.optJSONArray("artists") : so.optJSONArray("ar");
            List<String> names = new ArrayList<>();
            if (ar != null) for (int k = 0; k < ar.length(); k++) { JSONObject x = ar.optJSONObject(k); if (x != null) names.add(x.optString("name")); }
            double secs = (so.has("duration") ? so.optLong("duration") : so.optLong("dt")) / 1000.0;
            int sc = Lyrics.score(so.optString("name"), names, secs, s.title, s.artist, s.duration);
            if (sc > 0) ranked.add(new long[] { sc, so.optLong("id") });
        }
        Collections.sort(ranked, (a, b) -> Long.compare(b[0], a[0]));
        Lyrics plain = null;
        for (int i = 0; i < Math.min(3, ranked.size()); i++) {
            Http ly = get("https://music.163.com/api/song/lyric?id=" + ranked.get(i)[1] + "&lv=1&kv=1&tv=-1", h, 6000, 9000);
            JSONObject lj = json(ly.text);
            if (ly.status != 200 || lj == null || lj.optBoolean("pureMusic") || lj.optBoolean("nolyric")) continue;
            String text = lj.optJSONObject("lrc") != null ? lj.optJSONObject("lrc").optString("lyric", "") : "";
            if (text.trim().isEmpty() || text.contains("纯音乐，请欣赏")) continue;
            Lyrics r = Lyrics.parse(text, "NetEase");
            if (r == null || !r.hasText()) continue;
            if (r.synced) return r;
            if (plain == null) plain = r;
        }
        return plain;
    }

    // ------------------------------------------------------------------ QQ Music
    private Lyrics qq(Song s) throws Exception {
        String[][] h = { { "User-Agent", BROWSER }, { "Referer", "https://y.qq.com/portal/player.html" } };
        Http res = get("https://c.y.qq.com/soso/fcgi-bin/client_search_cp?w=" + enc(s.search()) + "&format=json&p=1&n=10&cr=1&new_json=1&inCharset=utf8&outCharset=utf-8", h, 6000, 9000);
        JSONObject j = json(res.text);
        if (res.status != 200 || j == null) throw new Exception("QQ " + res.status);
        JSONObject data = j.optJSONObject("data");
        JSONArray list = data != null && data.optJSONObject("song") != null ? data.optJSONObject("song").optJSONArray("list") : null;
        if (list == null) return null;
        List<Object[]> ranked = new ArrayList<>();                          // [score, mid]
        for (int i = 0; i < list.length(); i++) {
            JSONObject so = list.optJSONObject(i);
            if (so == null) continue;
            String mid = so.optString("mid", so.optString("songmid", ""));
            List<String> names = new ArrayList<>();
            JSONArray si = so.optJSONArray("singer");
            if (si != null) for (int k = 0; k < si.length(); k++) { JSONObject x = si.optJSONObject(k); if (x != null) names.add(x.optString("name")); }
            int sc = Lyrics.score(so.optString("name", so.optString("songname")), names, so.optDouble("interval", 0), s.title, s.artist, s.duration);
            if (sc > 0 && !mid.isEmpty()) ranked.add(new Object[] { sc, mid });
        }
        Collections.sort(ranked, (a, b) -> Integer.compare((Integer) b[0], (Integer) a[0]));
        Lyrics plain = null;
        for (int i = 0; i < Math.min(3, ranked.size()); i++) {
            Http ly = get("https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?songmid=" + enc((String) ranked.get(i)[1]) + "&format=json&nobase64=1&g_tk=5381", h, 6000, 9000);
            JSONObject lj = json(ly.text);
            if (ly.status != 200 || lj == null || !lj.has("lyric")) continue;
            String text = lj.optString("lyric", "");
            if (!text.contains("[") && !text.contains("\n") && text.matches("^[A-Za-z0-9+/=\\s]+$")) text = new String(Base64.decode(text, Base64.DEFAULT), StandardCharsets.UTF_8);
            text = Lyrics.decode(text);
            if (text.trim().isEmpty() || text.contains("此歌曲为没有填词的纯音乐")) continue;
            Lyrics r = Lyrics.parse(text, "QQ Music");
            if (r == null || !r.hasText()) continue;
            if (r.synced) return r;
            if (plain == null) plain = r;
        }
        return plain;
    }

    // ------------------------------------------------------------------ Musixmatch (the desktop app's API; a token is fetched once and kept)
    private Lyrics musixmatch(Song s) throws Exception {
        String[][] h = { { "User-Agent", BROWSER }, { "Cookie", "AWSELB=0; AWSELBCORS=0" } };
        String app = "web-desktop-app-v1.0";
        for (int attempt = 0; attempt < 2; attempt++) {
            if (mxmToken == null) {
                mxmToken = ctx.getSharedPreferences("prism", Context.MODE_PRIVATE).getString("mxm_token", null);
                if (mxmToken == null) {
                    Http t = get("https://apic-desktop.musixmatch.com/ws/1.1/token.get?app_id=" + app + "&user_language=en&t=" + System.currentTimeMillis(), h, 6000, 9000);
                    JSONObject m = json(t.text);
                    JSONObject body = m != null && m.optJSONObject("message") != null ? m.optJSONObject("message").optJSONObject("body") : null;
                    String tok = body != null ? body.optString("user_token", "") : "";
                    if (tok.isEmpty() || tok.contains("UpgradeOnlyUpgradeOnly")) return null;         // refused for now: the other providers carry on
                    mxmToken = tok;
                    ctx.getSharedPreferences("prism", Context.MODE_PRIVATE).edit().putString("mxm_token", tok).apply();
                }
            }
            String q = "format=json&namespace=lyrics_richsynched&subtitle_format=lrc&app_id=" + app + "&q_track=" + enc(s.title) + "&q_artist=" + enc(s.artist)
                    + "&q_artists=" + enc(s.artist) + "&q_album=" + enc(s.album) + "&usertoken=" + enc(mxmToken)
                    + (s.duration > 0 ? "&q_duration=" + Math.round(s.duration) + "&f_subtitle_length=" + Math.round(s.duration) : "");
            Http res = get("https://apic-desktop.musixmatch.com/ws/1.1/macro.subtitles.get?" + q, h, 6000, 9000);
            JSONObject msg = json(res.text) != null ? json(res.text).optJSONObject("message") : null;
            if (msg == null) throw new Exception("Musixmatch " + res.status);
            JSONObject head = msg.optJSONObject("header");
            if (head != null && head.optInt("status_code") == 401) {          // the token expired: a new one, once
                mxmToken = null; ctx.getSharedPreferences("prism", Context.MODE_PRIVATE).edit().remove("mxm_token").apply();
                continue;
            }
            JSONObject calls = msg.optJSONObject("body") != null ? msg.optJSONObject("body").optJSONObject("macro_calls") : null;
            if (calls == null) return null;
            JSONObject tr = macro(calls, "matcher.track.get");
            if (tr != null && tr.optJSONObject("track") != null && tr.optJSONObject("track").optInt("instrumental") == 1) return Lyrics.instrumental("Musixmatch");
            JSONObject sub = macro(calls, "track.subtitles.get");
            JSONArray sl = sub != null ? sub.optJSONArray("subtitle_list") : null;
            if (sl != null && sl.length() > 0 && sl.optJSONObject(0).optJSONObject("subtitle") != null) {
                Lyrics r = Lyrics.parse(sl.optJSONObject(0).optJSONObject("subtitle").optString("subtitle_body", ""), "Musixmatch");
                if (r != null && r.synced && r.hasText()) return r;
            }
            JSONObject ly = macro(calls, "track.lyrics.get");
            String body = ly != null && ly.optJSONObject("lyrics") != null ? ly.optJSONObject("lyrics").optString("lyrics_body", "") : "";
            body = body.replaceAll("(?im)\\*{3,}[^\\n]*not for commercial use[^\\n]*$", "").replaceAll("\\.{3}\\s*$", "");
            if (!body.trim().isEmpty()) return Lyrics.plain(body, "Musixmatch");
            return null;
        }
        return null;
    }
    private static JSONObject macro(JSONObject calls, String k) {
        JSONObject c = calls.optJSONObject(k);
        JSONObject m = c != null ? c.optJSONObject("message") : null;
        if (m == null || m.optJSONObject("header") == null || m.optJSONObject("header").optInt("status_code") != 200) return null;
        return m.optJSONObject("body");
    }

    // ------------------------------------------------------------------ Genius: plain lyrics read from the song page (last, as on the desktop)
    private Lyrics genius(Song s) throws Exception {
        String[][] h = { { "User-Agent", BROWSER } };
        Http res = get("https://genius.com/api/search/multi?per_page=5&q=" + enc(s.search()), h, 6000, 9000);
        JSONObject j = json(res.text);
        if (res.status != 200 || j == null) throw new Exception("Genius " + res.status);
        JSONArray secs = j.optJSONObject("response") != null ? j.optJSONObject("response").optJSONArray("sections") : null;
        List<Object[]> ranked = new ArrayList<>();
        if (secs != null) for (int i = 0; i < secs.length(); i++) {
            JSONArray hits = secs.optJSONObject(i) != null ? secs.optJSONObject(i).optJSONArray("hits") : null;
            if (hits != null) for (int k = 0; k < hits.length(); k++) {
                JSONObject hi = hits.optJSONObject(k);
                JSONObject r = hi != null && "song".equals(hi.optString("type")) ? hi.optJSONObject("result") : null;
                if (r == null || r.optString("url").isEmpty()) continue;
                List<String> names = new ArrayList<>();
                if (r.optJSONObject("primary_artist") != null) names.add(r.optJSONObject("primary_artist").optString("name"));
                names.add(r.optString("artist_names"));
                int sc = Lyrics.score(r.optString("title"), names, 0, s.title, s.artist, 0);
                if (sc > 0) ranked.add(new Object[] { sc, r });
            }
        }
        Collections.sort(ranked, (a, b) -> Integer.compare((Integer) b[0], (Integer) a[0]));
        for (int i = 0; i < Math.min(2, ranked.size()); i++) {
            JSONObject r = (JSONObject) ranked.get(i)[1];
            if (r.optBoolean("instrumental")) return Lyrics.instrumental("Genius");
            Http page = get("https://genius.com" + Uri.parse(r.optString("url")).getPath(), new String[][] { { "User-Agent", BROWSER }, { "Accept", "text/html" } }, 6000, 12000);
            if (page.status != 200) continue;
            String text = geniusText(page.text);
            if (text.trim().isEmpty()) continue;
            Lyrics p = Lyrics.plain(text, "Genius");
            if (p.hasText()) return p;
        }
        return null;
    }
    /** the text of every <div data-lyrics-container="true"> (they can hold other divs), without Genius's header */
    static String geniusText(String html) {
        StringBuilder out = new StringBuilder();
        Pattern div = Pattern.compile("<(/?)div\\b[^>]*>", Pattern.CASE_INSENSITIVE);
        int from = 0;
        while (true) {
            int at = html.indexOf("data-lyrics-container=\"true\"", from);
            if (at < 0) break;
            int start = html.indexOf('>', at) + 1, depth = 1, end = html.length();
            Matcher m = div.matcher(html);
            m.region(start, html.length());
            while (m.find()) { depth += m.group(1).isEmpty() ? 1 : -1; if (depth == 0) { end = m.start(); break; } }
            String part = html.substring(start, end).replaceAll("(?is)<div[^>]*data-exclude-from-selection=\"true\".*?</div>", "");
            out.append(Lyrics.decode(part.replaceAll("(?i)<br\\s*/?>", "\n").replaceAll("<[^>]+>", ""))).append('\n');
            from = Math.max(end, start) + 1;
        }
        return out.toString().replace('\u00a0', ' ');
    }

    // ------------------------------------------------------------------ HTTP
    static final class Http { int status; String text = ""; }
    static Http get(String url, String[][] headers, int connectMs, int readMs) throws Exception { return request(url, "GET", null, headers, connectMs, readMs, 3); }
    private static Http post(String url, String form, String[][] headers) throws Exception { return request(url, "POST", form, headers, 6000, 9000, 3); }
    private static Http request(String url, String method, String form, String[][] headers, int connectMs, int readMs, int redirects) throws Exception {
        HttpURLConnection c = (HttpURLConnection) new URL(url).openConnection();
        c.setConnectTimeout(connectMs); c.setReadTimeout(readMs);
        c.setInstanceFollowRedirects(false);
        c.setRequestMethod(method);
        c.setRequestProperty("Accept", "application/json, text/html;q=0.9, */*;q=0.5");
        if (headers != null) for (String[] kv : headers) c.setRequestProperty(kv[0], kv[1]);
        if (form != null) {
            c.setDoOutput(true);
            c.setRequestProperty("Content-Type", "application/x-www-form-urlencoded");
            c.getOutputStream().write(form.getBytes(StandardCharsets.UTF_8));
        }
        Http h = new Http();
        h.status = c.getResponseCode();
        if (h.status >= 300 && h.status < 400 && redirects > 0 && c.getHeaderField("Location") != null) {
            String next = new URL(new URL(url), c.getHeaderField("Location")).toString();
            c.disconnect();
            return request(next, "GET", null, headers, connectMs, readMs, redirects - 1);
        }
        InputStream in = h.status >= 400 ? c.getErrorStream() : c.getInputStream();
        if (in != null) {
            ByteArrayOutputStream b = new ByteArrayOutputStream();
            byte[] buf = new byte[16384]; int n;
            while ((n = in.read(buf)) > 0) { b.write(buf, 0, n); if (b.size() > 8 * 1024 * 1024) break; }
            in.close();
            h.text = b.toString("UTF-8");
        }
        c.disconnect();
        return h;
    }
    /** JSON, or the JSON inside a JSONP answer (callback({...})) */
    private static JSONObject json(String t) {
        if (t == null) return null;
        try { return new JSONObject(t); } catch (Exception e) {
            Matcher m = Pattern.compile("^\\s*[\\w$.]+\\s*\\(([\\s\\S]*)\\)\\s*;?\\s*$").matcher(t);
            if (m.find()) { try { return new JSONObject(m.group(1)); } catch (Exception ignored) { } }
            return null;
        }
    }
    static String enc(String s) { return Uri.encode(s == null ? "" : s); }
    private static String hash(String s) {
        try {
            byte[] d = MessageDigest.getInstance("SHA-1").digest(s.getBytes(StandardCharsets.UTF_8));
            StringBuilder b = new StringBuilder();
            for (int i = 0; i < 10; i++) b.append(String.format("%02x", d[i]));
            return b.toString();
        } catch (Exception e) { return Integer.toHexString(s.hashCode()); }
    }
    /** keeps the cache to the newest 1500 songs */
    private void trim() {
        File[] fs = dir.listFiles();
        if (fs == null || fs.length <= 1500) return;
        java.util.Arrays.sort(fs, (a, b) -> Long.compare(a.lastModified(), b.lastModified()));
        for (int i = 0; i < fs.length - 1500; i++) fs[i].delete();
    }
}
