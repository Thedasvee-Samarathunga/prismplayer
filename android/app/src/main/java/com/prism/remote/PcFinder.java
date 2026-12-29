package com.prism.remote;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;

import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

/**
 * Finds Prism on the home Wi-Fi without typing an address: asks every address of the phone's network (its /24) on Prism's phone-remote
 * port whether it serves Prism's phone page. About 2 to 3 seconds. Runs on a background thread.
 */
final class PcFinder {
    static final int[] PORTS = { MainActivity.DEFAULT_PORT };

    /** the addresses ("http://192.168.1.20:17614/") that answered as Prism, nearest first */
    static List<String> find(Context c) {
        List<String> found = Collections.synchronizedList(new ArrayList<>());
        byte[] mine = ownAddress(c);
        if (mine == null) return found;
        ExecutorService pool = Executors.newFixedThreadPool(48);
        for (int i = 1; i < 255; i++) {
            if ((mine[3] & 0xFF) == i) continue;
            final String ip = (mine[0] & 0xFF) + "." + (mine[1] & 0xFF) + "." + (mine[2] & 0xFF) + "." + i;
            for (int port : PORTS) pool.execute(() -> { if (isPrism(ip, port)) found.add("http://" + ip + ":" + port + "/"); });
        }
        pool.shutdown();
        try { pool.awaitTermination(12, TimeUnit.SECONDS); } catch (InterruptedException ignored) { }
        pool.shutdownNow();
        List<String> out = new ArrayList<>(found);
        Collections.sort(out);
        return out;
    }

    static boolean isPrism(String ip, int port) {
        try {
            HttpURLConnection h = (HttpURLConnection) new URL("http://" + ip + ":" + port + "/").openConnection();
            h.setConnectTimeout(450); h.setReadTimeout(1500);
            if (h.getResponseCode() != 200) { h.disconnect(); return false; }
            byte[] buf = new byte[4096]; int n = 0, r;
            try (InputStream in = h.getInputStream()) { while (n < buf.length && (r = in.read(buf, n, buf.length - n)) > 0) n += r; }
            h.disconnect();
            String head = new String(buf, 0, n, StandardCharsets.UTF_8);
            return head.contains("<title>Prism Remote</title>");
        } catch (Exception e) { return false; }
    }

    /** the phone's own IPv4 address on the current network (Wi-Fi), or null (no network / mobile data only) */
    static byte[] ownAddress(Context c) {
        ConnectivityManager cm = c.getSystemService(ConnectivityManager.class);
        Network n = cm != null ? cm.getActiveNetwork() : null;
        LinkProperties lp = n != null ? cm.getLinkProperties(n) : null;
        if (lp == null) return null;
        for (LinkAddress la : lp.getLinkAddresses()) {
            InetAddress a = la.getAddress();
            if (a instanceof Inet4Address && !a.isLoopbackAddress() && a.isSiteLocalAddress()) return a.getAddress();
        }
        return null;
    }
}
