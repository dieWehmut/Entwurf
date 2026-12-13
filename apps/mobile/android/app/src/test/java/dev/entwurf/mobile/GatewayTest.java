package dev.entwurf.mobile;

import org.json.JSONObject;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assume.assumeNotNull;

public class GatewayTest {
    @Test
    public void rejectsForeignOriginsAndMalformedCodesBeforeSending() {
        for (String address : new String[] {
                "http://example.org:48124", "http://127.0.0.1:70000",
                "http://10.0.2.2:48124@remote", "http://127.0.0.1:48124/v1",
                "http://localhost:8080?token=value", "http://127.0.0.1:123#fragment"
        }) {
            assertThrows(IllegalArgumentException.class, () -> Gateway.pair(address, "123456"));
        }
        assertThrows(IllegalArgumentException.class,
                () -> Gateway.pair("http://127.0.0.1:48124", "12"));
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
            assertEquals(0, gateway.projects().length());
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
            assertEquals(401, assertThrows(Gateway.Rejected.class, gateway::projects).status);
        } finally {
            child.destroy();
            if (!child.waitFor(3, TimeUnit.SECONDS)) child.destroyForcibly();
        }
    }
}
