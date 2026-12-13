package dev.entwurf.mobile;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.concurrent.FutureTask;
import java.util.concurrent.TimeUnit;

import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;

import dev.entwurf.mobile.MobileViewModel.Page;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

public class SessionStoreTest {
    private static final String ORIGIN = "http://127.0.0.1:48124";
    private static final String TOKEN = "a".repeat(64);
    private static final long HOUR = TimeUnit.HOURS.toMillis(1);

    private static Gateway restore(String origin, String token, long startedAt) throws Exception {
        return Gateway.restore(new JSONObject().put("origin", origin).put("token", token)
                .put("startedAt", startedAt).toString().getBytes(StandardCharsets.UTF_8));
    }

    @Test
    public void authenticatedRecordBindsAddressAndTokenAndDoesNotRenewLease() throws Exception {
        SecretKey key = KeyGenerator.getInstance("AES").generateKey();
        Gateway gateway = restore(ORIGIN, TOKEN, System.currentTimeMillis() - HOUR / 2);
        byte[] sealed = SessionStore.seal(key, gateway);
        assertFalse(Arrays.equals(sealed, SessionStore.seal(key, gateway)));
        String bytes = new String(sealed, StandardCharsets.ISO_8859_1);
        assertFalse(bytes.contains(TOKEN));
        assertFalse(bytes.contains(ORIGIN));
        Gateway restored = SessionStore.open(key, sealed);
        assertEquals(ORIGIN, restored.origin());
        assertTrue(restored.timeLeft() > 0 && restored.timeLeft() <= HOUR / 2);

        SecretKey replacement = KeyGenerator.getInstance("AES").generateKey();
        assertThrows(GeneralSecurityException.class, () -> SessionStore.open(replacement, sealed));
        assertThrows(GeneralSecurityException.class, () -> SessionStore.open(key, new byte[9]));
        for (int index : new int[] {0, 12, sealed.length - 1}) {
            byte[] modified = sealed.clone();
            modified[index] ^= 1;
            assertThrows(GeneralSecurityException.class, () -> SessionStore.open(key, modified));
        }
    }

    @Test
    public void rejectsExpiredFutureAndMalformedSessionsBeforeIo() {
        long now = System.currentTimeMillis();
        assertThrows(Gateway.Rejected.class, () -> restore(ORIGIN, TOKEN, now - HOUR));
        assertThrows(Gateway.Rejected.class, () -> restore(ORIGIN, TOKEN, now + HOUR));
        assertThrows(Gateway.Rejected.class, () -> restore(ORIGIN, TOKEN + "\r\n", now));
        assertThrows(Gateway.Rejected.class, () -> restore(ORIGIN, "123456", now));
        assertThrows(Gateway.Rejected.class, () -> restore("localhost", TOKEN, now));
        assertThrows(IllegalArgumentException.class, () -> restore("http://8.8.8.8:48124", TOKEN, now));
    }

    @Test
    public void revalidatesPrivateOriginUnderTheInstalledBuildPolicy() throws Exception {
        String lan = "http://192.168.1.17:48124";
        long now = System.currentTimeMillis();
        if ("release".equals(BuildConfig.BUILD_TYPE)) {
            assertThrows(IllegalArgumentException.class, () -> restore(lan, TOKEN, now));
        } else {
            assertEquals(lan, restore(lan, TOKEN, now).origin());
        }
    }

    @Test(timeout = 10000)
    public void aLostWriteResponseRecoversWithAuthenticatedReadsOnly() throws Exception {
        try (ServerSocket server = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"))) {
            server.setSoTimeout(3000);
            Gateway gateway = restore("http://127.0.0.1:" + server.getLocalPort(), TOKEN,
                    System.currentTimeMillis());
            String[] requests = {"POST /v1/projects", "GET /v1/projects",
                    "GET /v1/projects/p", "GET /v1/projects/p/tasks/t"};
            String[] replies = {null, "{\"projects\":[{\"key\":\"p\"}]}",
                    "{\"key\":\"p\",\"tasks\":[{\"id\":\"t\"}]}", "{\"id\":\"t\",\"state\":\"DRAFT\"}"};
            FutureTask<Void> transport = new FutureTask<>(() -> {
                for (int i = 0; i < requests.length; i++) {
                    try (Socket client = server.accept()) {
                        client.setSoTimeout(2500);
                        BufferedReader input = new BufferedReader(
                                new InputStreamReader(client.getInputStream(), StandardCharsets.UTF_8));
                        assertTrue(input.readLine().startsWith(requests[i] + " HTTP/"));
                        int length = 0;
                        boolean authenticated = false;
                        for (String line; !(line = input.readLine()).isEmpty(); ) {
                            if (line.startsWith("Content-Length: ")) length = Integer.parseInt(line.substring(16));
                            if (line.equals("Authorization: Bearer " + TOKEN)) authenticated = true;
                        }
                        assertTrue(authenticated);
                        input.skip(length);
                        if (replies[i] == null) continue; // Lost acknowledgement after a write.
                        String response = "HTTP/1.0 200 OK\r\nContent-Length: " + replies[i].length()
                                + "\r\n\r\n" + replies[i];
                        client.getOutputStream().write(response.getBytes(StandardCharsets.US_ASCII));
                    }
                }
                return null;
            });
            new Thread(transport).start();
            assertThrows(IOException.class, () -> gateway.createProject("one"));
            Page projects = new Page(new JSONArray(), null, null).reload(gateway);
            assertEquals(1, projects.projects.length());
            Page project = new Page(null, projects.projects.getJSONObject(0), null).reload(gateway);
            Page task = new Page(null, project.project, project.project.getJSONArray("tasks")
                    .getJSONObject(0)).reload(gateway);
            assertEquals("DRAFT", task.task.getString("state"));
            transport.get();
        }
    }
}
