package dev.entwurf.mobile;

import android.graphics.Bitmap;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.Proxy;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.concurrent.TimeUnit;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** One session tied to one validated computer address. Use a worker thread for I/O. */
final class Gateway {
    private static final Pattern ADDRESS = Pattern.compile(
            " *(?:http://)?(localhost|(?:[0-9]{1,3}\\.){3}[0-9]{1,3})(?::([1-9][0-9]{0,4}))?/? *");
    private static final int DEFAULT_PORT = 48124;
    private static final int MAX_BYTES = 2 * 1024 * 1024;
    private static final int MAX_IMAGE_BYTES = 32 * 1024 * 1024;
    private static final long IMAGE_DEADLINE_MILLIS = 30_000;
    private static final long LIFETIME = TimeUnit.HOURS.toMillis(1);
    private final String origin;
    private final long startedAt;
    private final long deadlineNanos;
    // Read by the worker and preview pool. Only an explicit 401 may clear it.
    private volatile String token;

    static final class Rejected extends IOException {
        final int status;

        Rejected(int status) {
            super("HTTP " + status);
            this.status = status;
        }
    }

    private Gateway(String address, long startedAt) {
        origin = normalizeOrigin(address);
        this.startedAt = startedAt;
        deadlineNanos = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(wallTimeLeft());
    }

    private long wallTimeLeft() {
        long age = System.currentTimeMillis() - startedAt;
        return age >= 0 && age < LIFETIME ? LIFETIME - age : 0;
    }

    long timeLeft() {
        long remaining = TimeUnit.NANOSECONDS.toMillis(deadlineNanos - System.nanoTime());
        return token == null ? 0 : Math.max(0, Math.min(remaining, wallTimeLeft()));
    }

    String origin() {
        return origin;
    }

    byte[] encodeSession() throws JSONException, Rejected {
        if (timeLeft() == 0) throw new Rejected(401);
        return new JSONObject().put("origin", origin).put("token", token).put("startedAt", startedAt)
                .toString().getBytes(StandardCharsets.UTF_8);
    }

    static Gateway restore(byte[] data) throws JSONException, IOException {
        JSONObject session = new JSONObject(new String(data, StandardCharsets.UTF_8));
        String address = session.getString("origin");
        Gateway gateway = new Gateway(address, session.getLong("startedAt"));
        gateway.token = session.getString("token");
        if (!gateway.origin.equals(address) || !gateway.token.matches("[0-9a-f]{64}")
                || gateway.timeLeft() == 0) throw new Rejected(401);
        return gateway;
    }

    static String normalizeOrigin(String address) {
        Matcher match = ADDRESS.matcher(address);
        if (!match.matches()) throw new IllegalArgumentException("Invalid computer address");
        String host = "localhost".equals(match.group(1)) ? "127.0.0.1" : match.group(1);
        int port = match.group(2) == null ? DEFAULT_PORT : Integer.parseInt(match.group(2));
        if (port > 65535 || !allowedHost(host)) {
            throw new IllegalArgumentException("Invalid local endpoint");
        }
        return "http://" + host + ":" + port;
    }

    // Android's network security config cannot express CIDR. Check the whole literal
    // here before constructing any URL, without resolving DNS or accepting octal.
    private static boolean allowedHost(String host) {
        if (host.equals("127.0.0.1") || host.equals("10.0.2.2")) return true;
        if (!BuildConfig.TRUSTED_LAN) return false;
        String[] parts = host.split("\\.");
        for (String part : parts) {
            if ((part.length() > 1 && part.startsWith("0")) || Integer.parseInt(part) > 255) {
                return false;
            }
        }
        int second = Integer.parseInt(parts[1]);
        return parts[0].equals("10")
                || (parts[0].equals("172") && second >= 16 && second <= 31)
                || (parts[0].equals("192") && second == 168);
    }

    static Gateway pair(String address, String code) throws IOException, JSONException {
        Gateway gateway = new Gateway(address, System.currentTimeMillis());
        if (!code.matches("[0-9]{6}")) throw new IllegalArgumentException("Invalid code");
        JSONObject answer = gateway.request("POST", "/pair", new JSONObject().put("code", code));
        String token = answer.getString("token");
        if (!token.matches("[0-9a-f]{64}")) throw new IOException("Invalid session");
        gateway.token = token;
        return gateway;
    }

    JSONArray projects() throws IOException, JSONException {
        return request("GET", "/projects", null).getJSONArray("projects");
    }

    JSONObject createProject(String name) throws IOException, JSONException {
        return request("POST", "/projects", new JSONObject().put("name", name));
    }

    JSONObject project(String key) throws IOException, JSONException {
        return request("GET", "/projects/" + segment(key), null);
    }

    JSONObject createTask(String key, String title, String chapter) throws IOException, JSONException {
        JSONObject input = new JSONObject().put("title", title).put("chapter", chapter);
        return request("POST", "/projects/" + segment(key) + "/tasks", input);
    }

    JSONObject task(String key, String id) throws IOException, JSONException {
        return request("GET", "/projects/" + segment(key) + "/tasks/" + segment(id), null);
    }

    /** Verified original image, downsampled so its long edge is at most 2048px. Runs on the preview pool. */
    Bitmap preview(String key, String taskId, String sha256) throws IOException {
        checkCancelled();
        if (timeLeft() == 0) {
            token = null;
            throw new Rejected(401);
        }
        if (sha256 == null || !sha256.matches("[0-9a-f]{64}")) {
            throw new IOException("Invalid image hash");
        }
        String route = "/projects/" + segment(key) + "/tasks/" + segment(taskId) + "/image";
        byte[] data = imageBytes(route, sha256);
        checkCancelled();
        return ImageDecoder.decode(data);
    }

    void disconnect() throws IOException, JSONException {
        try {
            request("DELETE", "/session", null);
        } finally {
            token = null;
        }
    }

    private static String segment(String id) throws IOException {
        if (!id.matches("[A-Za-z0-9_-]{1,128}")) throw new IOException("Invalid identifier");
        return id;
    }

    // Same transport rules as request(): no redirects, fixed timeouts, bounded body.
    // The body is hashed while streaming and must match the task's recorded SHA-256.
    // One overall deadline bounds trickling servers; interruption cancels promptly.
    private byte[] imageBytes(String route, String sha256) throws IOException {
        long deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(IMAGE_DEADLINE_MILLIS);
        URL url = new URL(origin + "/v1" + route);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(remainingMillis(deadline, 5000));
            connection.setReadTimeout(remainingMillis(deadline, 15000));
            connection.setRequestMethod("GET");
            connection.setRequestProperty("Accept", "image/png, image/jpeg, image/webp");
            connection.setRequestProperty("Authorization", "Bearer " + token);
            int status = connection.getResponseCode();
            // 403 is an operation-level refusal (for example an integrity
            // conflict), never a reason to discard a valid session.
            if (status == 401) token = null;
            if (status != 200) throw new Rejected(status);
            checkDeadline(deadline);
            long declared = connection.getContentLengthLong();
            if (declared > MAX_IMAGE_BYTES) throw new IOException("Image too large");
            MessageDigest digest;
            try {
                digest = MessageDigest.getInstance("SHA-256");
            } catch (NoSuchAlgorithmException impossible) {
                throw new IOException("SHA-256 unavailable", impossible);
            }
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream(
                        declared > 0 ? (int) declared : 8192);
                byte[] buffer = new byte[8192];
                int count;
                while (true) {
                    checkDeadline(deadline);
                    count = input.read(buffer);
                    if (count == -1) break;
                    checkDeadline(deadline);
                    if (bytes.size() + count > MAX_IMAGE_BYTES) throw new IOException("Image too large");
                    digest.update(buffer, 0, count);
                    bytes.write(buffer, 0, count);
                }
                byte[] data = bytes.toByteArray();
                if (data.length == 0) throw new IOException("Empty image");
                StringBuilder hex = new StringBuilder(64);
                for (byte b : digest.digest()) {
                    hex.append(Character.forDigit((b >> 4) & 0xf, 16));
                    hex.append(Character.forDigit(b & 0xf, 16));
                }
                if (!MessageDigest.isEqual(hex.toString().getBytes(StandardCharsets.US_ASCII),
                        sha256.getBytes(StandardCharsets.US_ASCII))) {
                    throw new IOException("Image hash mismatch");
                }
                return data;
            }
        } finally {
            connection.disconnect();
        }
    }

    private static int remainingMillis(long deadline, int limit) throws IOException {
        checkDeadline(deadline);
        long remaining = TimeUnit.NANOSECONDS.toMillis(deadline - System.nanoTime());
        return (int) Math.max(1, Math.min(limit, remaining));
    }

    private static void checkCancelled() throws IOException {
        if (Thread.currentThread().isInterrupted()) throw new IOException("Preview cancelled");
    }

    private static void checkDeadline(long deadline) throws IOException {
        checkCancelled();
        if (System.nanoTime() - deadline >= 0) throw new IOException("Image transfer timed out");
    }

    private JSONObject request(String method, String route, JSONObject body)
            throws IOException, JSONException {
        boolean pairing = route.equals("/pair");
        if (!pairing && timeLeft() == 0) {
            token = null;
            throw new Rejected(401);
        }
        URL url = new URL(origin + "/v1" + route);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(15000);
            connection.setRequestMethod(method);
            connection.setRequestProperty("Accept", "application/json");
            if (!pairing) connection.setRequestProperty("Authorization", "Bearer " + token);
            if (body != null) {
                byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
                connection.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                connection.setDoOutput(true);
                connection.setFixedLengthStreamingMode(bytes.length);
                try (OutputStream output = connection.getOutputStream()) {
                    output.write(bytes);
                }
            }
            int status = connection.getResponseCode();
            // Only 401 invalidates credentials; 403 is an operation error
            // (for example an integrity conflict) that leaves the session valid.
            if (status == 401) token = null;
            if (status == 204) return new JSONObject();
            if (status != 200) throw new Rejected(status);
            try (InputStream input = connection.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buffer = new byte[8192];
                int count;
                while ((count = input.read(buffer)) != -1) {
                    if (bytes.size() + count > MAX_BYTES) throw new IOException("Response too large");
                    bytes.write(buffer, 0, count);
                }
                return new JSONObject(bytes.toString("UTF-8"));
            }
        } finally {
            connection.disconnect();
        }
    }
}
