package dev.entwurf.mobile;

import org.json.JSONObject;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeNotNull;

public class GatewayTest {
    @Test
    public void keepsUsbAndEmulatorAddressesInEveryBuild() {
        assertEquals("http://127.0.0.1:48124", Gateway.normalizeOrigin("127.0.0.1"));
        assertEquals("http://127.0.0.1:9090", Gateway.normalizeOrigin(" http://localhost:9090/ "));
        assertEquals("http://10.0.2.2:48124", Gateway.normalizeOrigin("http://10.0.2.2:48124"));
    }

    @Test
    public void privateAddressesRequireLanOrDebugAndFillInDefaults() {
        String[][] cases = {
                {"10.23.45.67", "http://10.23.45.67:48124"},
                {"http://10.255.255.254:48124", "http://10.255.255.254:48124"},
                {"172.16.0.1:48124", "http://172.16.0.1:48124"},
                {"http://172.31.255.2/", "http://172.31.255.2:48124"},
                {"192.168.0.2", "http://192.168.0.2:48124"},
                {"192.168.255.1:65535", "http://192.168.255.1:65535"},
        };
        for (String[] example : cases) {
            if ("debug".equals(BuildConfig.BUILD_TYPE) || "lan".equals(BuildConfig.BUILD_TYPE)) {
                assertEquals(example[1], Gateway.normalizeOrigin(example[0]));
            } else {
                assertThrows(IllegalArgumentException.class, () -> Gateway.normalizeOrigin(example[0]));
            }
        }
    }

    @Test
    public void rejectsForeignOriginsAndMalformedCodesBeforeSending() {
        for (String address : new String[] {
                "", "0.0.0.0", "8.8.8.8", "11.0.0.1", "100.64.0.1", "127.0.0.2",
                "169.254.1.1", "172.15.255.255", "172.32.0.1", "192.167.1.1", "192.169.1.1",
                "224.0.0.1", "255.255.255.255", "[::1]", "[::ffff:10.0.0.1]",
                "10.1", "10.0.1", "10.0.0.1.", "10..0.1", "10.0.0.256", "10.999.0.1",
                "010.0.0.1", "10.01.0.1", "192.168.0.00", "10.0.0.１", "0x0a.0.0.1",
                "167772161", "10.0.0.+1", "10%2e0.0.1", "10.0.0.1\r\n", "10.0.0.1\u0000",
                "https://10.0.0.1", "//10.0.0.1", "http://example.org:48124", "localhost.local",
                "http://10.0.0.1.example.org", "host.10.0.0.1", "10.0.0.1\\@example.org",
                "http://user:pass@192.168.1.1", "10.0.0.1@127.0.0.1", "http://@10.0.0.1",
                "10.0.0.1:", "10.0.0.1:0", "10.0.0.1:04812", "10.0.0.1:65536",
                "http://127.0.0.1:70000", "10.0.0.1//", "10.0.0.1/?foo", "10.0.0.1/#",
                "http://10.0.2.2:48124@remote", "http://127.0.0.1:48124/v1",
                "http://localhost:8080?token=value", "http://127.0.0.1:123#fragment"
        }) {
            assertThrows(address, IllegalArgumentException.class, () -> Gateway.normalizeOrigin(address));
        }
        assertThrows(IllegalArgumentException.class,
                () -> Gateway.pair("http://127.0.0.1:48124", "12"));
    }

    @Test(timeout = 10000)
    public void refusesToRedirectPairingOrAuthenticatedRequests() throws Exception {
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            String address = "127.0.0.1:" + server.getLocalPort();
            String redirect = "302 Found\r\nLocation: /elsewhere\r\nContent-Length: 0\r\n\r\n";
            String body = "{\"token\":\"" + "a".repeat(64) + "\"}";
            String paired = "200 OK\r\nContent-Length: " + body.length() + "\r\n\r\n" + body;
            FutureTask<Void> replies = new FutureTask<>(() -> {
                for (String response : new String[]{redirect, paired, redirect}) {
                    try (Socket client = server.accept()) {
                        client.setSoTimeout(3000);
                        BufferedReader input = new BufferedReader(
                                new InputStreamReader(client.getInputStream(), StandardCharsets.US_ASCII));
                        int length = 0;
                        for (String line; !(line = input.readLine()).isEmpty(); ) {
                            if (line.startsWith("Content-Length: ")) {
                                length = Integer.parseInt(line.substring("Content-Length: ".length()));
                            }
                        }
                        input.skip(length);
                        client.getOutputStream().write(("HTTP/1.0 " + response)
                                .getBytes(StandardCharsets.US_ASCII));
                    }
                }
                return null;
            });
            new Thread(replies).start();
            assertEquals(302, assertThrows(Gateway.Rejected.class,
                    () -> Gateway.pair(address, "123456")).status);
            Gateway gateway = Gateway.pair(address, "123456");
            assertEquals(302, assertThrows(Gateway.Rejected.class, gateway::projects).status);
            replies.get();
        }
    }

    @Test(timeout = 30000)
    public void roundTripAgainstNativeBinary() throws Exception {
        String binary = System.getenv("ENTWURF_MOBILE_BIN");
        assumeNotNull(binary);
        Path root = Files.createTempDirectory(Files.createDirectories(Path.of("build")), "loopback-");
        Process child = new ProcessBuilder(binary, "--root", root.toString(), "--port", "0").start();
        try (BufferedReader reader = new BufferedReader(
                new InputStreamReader(child.getInputStream(), StandardCharsets.UTF_8))) {
            String address = reader.readLine().substring("Gateway: ".length());
            String code = reader.readLine().split(" ")[2];
            Gateway gateway = Gateway.pair(address, code);
            assertEquals(401, assertThrows(Gateway.Rejected.class,
                    () -> Gateway.pair(address, code)).status);
            SecretKey keyForTest = KeyGenerator.getInstance("AES").generateKey();
            Gateway restored = SessionStore.open(keyForTest, SessionStore.seal(keyForTest, gateway));
            assertEquals(Gateway.normalizeOrigin(address), restored.origin());
            assertEquals(0, restored.projects().length());
            JSONObject project = gateway.createProject("函数图像");
            String key = project.getString("key");
            assertEquals(key, gateway.projects().getJSONObject(0).getString("key"));
            JSONObject task = gateway.createTask(key, "二次函数", "第一节");
            String id = task.getString("id");
            assertEquals(id, gateway.project(key).getJSONArray("tasks").getJSONObject(0).getString("id"));
            assertEquals("第一节", gateway.task(key, id).getString("chapter"));
            Path folder = root.resolve(project.getString("folder"));
            assertTrue(Files.size(folder.resolve("project.sqlite3")) > 0);
            byte[] mirror = Files.readAllBytes(folder.resolve("project.json"));
            assertTrue(new String(mirror, StandardCharsets.UTF_8).contains(id));
            gateway.disconnect();
            assertEquals(401, assertThrows(Gateway.Rejected.class, restored::projects).status);
            assertEquals(0, restored.timeLeft());
            assertEquals(401, assertThrows(Gateway.Rejected.class, gateway::projects).status);
        } finally {
            child.destroy();
            if (!child.waitFor(3, TimeUnit.SECONDS)) child.destroyForcibly();
        }
    }
}
