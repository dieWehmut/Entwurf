package dev.diewehmut.companion;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.net.DatagramPacket;
import java.net.InetAddress;
import java.net.URI;
import java.nio.charset.StandardCharsets;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

public class EntwurfCompanionTest {
    private static final String FILE = "Entwurf-Android.apk";
    private static final String URL =
            "https://github.com/dieWehmut/Entwurf/releases/download/android-v1.0.2/" + FILE;

    private static DatagramPacket packet(JSONObject reply, String ip) throws Exception {
        byte[] data = reply.toString().getBytes(StandardCharsets.UTF_8);
        return new DatagramPacket(data, data.length, InetAddress.getByName(ip), 48777);
    }

    @Test
    public void discoveredAddressComesFromTheReplySourceForThisAppAndRound() throws Exception {
        assertEquals("192.168.1.23", DeviceDiscovery.parseHint("http://192.168.1.23:48124"));
        assertNull(DeviceDiscovery.parseHint("8.8.8.8"));
        assertNull(DeviceDiscovery.parseHint("http://a:password@192.168.1.23"));
        DeviceDiscovery discovery = new DeviceDiscovery("Entwurf");
        JSONObject reply = new JSONObject(new String(discovery.request(), StandardCharsets.UTF_8));
        String nonce = reply.getString("nonce");
        reply.put("name", "电脑").put("address", "http://8.8.8.8").put("port", 48124);
        discovery.accept(packet(reply, "8.8.8.8"));
        discovery.accept(packet(reply.put("app", "Orchester"), "192.168.1.23"));
        discovery.accept(packet(reply.put("app", "Entwurf").put("nonce", "wrong"), "192.168.1.23"));
        discovery.accept(packet(reply.put("nonce", nonce).put("port", 7337), "192.168.1.23"));
        assertEquals(0, discovery.results().length());
        discovery.accept(packet(reply.put("port", 48124), "192.168.1.23"));
        discovery.accept(packet(reply, "192.168.1.23"));
        assertEquals(1, discovery.results().length());
        JSONObject found = discovery.results().getJSONObject(0);
        assertEquals("http://192.168.1.23:48124", found.getString("address"));
        assertEquals("局域网", found.getString("network"));
        assertEquals("电脑", found.getString("name"));
    }

    @Test
    public void updateRequiresBothEntwurfAssetsAndTheInstalledSigner() throws Exception {
        assertEquals(10001, GithubUpdater.versionCode("android-v1.0.1"));
        JSONArray files = new JSONArray().put(new JSONObject().put("name", FILE)
                .put("browser_download_url", URL).put("size", 100));
        JSONArray releases = new JSONArray().put(new JSONObject().put("tag_name", "android-v1.0.2")
                .put("draft", false).put("prerelease", false).put("assets", files));
        assertThrows(GithubUpdater.UpdateException.class,
                () -> GithubUpdater.selectRelease("Entwurf", releases.toString()));
        files.put(new JSONObject().put("name", FILE + ".sha256")
                .put("browser_download_url", URL + ".sha256").put("size", 90));
        GithubUpdater.Release next = GithubUpdater.selectRelease("Entwurf", releases.toString());
        assertEquals(10002, next.code);
        String app = "dev.entwurf.mobile";
        GithubUpdater.Apk current = new GithubUpdater.Apk(app, "1.0.1", 10001, "original");
        GithubUpdater.verify(next, current, new GithubUpdater.Apk(app, "1.0.2", 10002, "original"));
        assertThrows(GithubUpdater.UpdateException.class, () -> GithubUpdater.verify(next, current,
                new GithubUpdater.Apk(app, "1.0.2", 10002, "changed")));
        assertThrows(GithubUpdater.UpdateException.class,
                () -> GithubUpdater.redirect(URI.create(URL), "http://github.com/file.apk"));
        assertThrows(GithubUpdater.UpdateException.class,
                () -> GithubUpdater.redirect(URI.create(URL), "https://github.com.example.org/file.apk"));
    }
}
