package dev.entwurf.mobile;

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
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** One in-memory session tied to one loopback endpoint. Only call on a worker thread. */
final class Gateway {
    private static final Pattern LOCAL = Pattern.compile(
            "http://(127\\.0\\.0\\.1|localhost|10\\.0\\.2\\.2):([1-9][0-9]{0,4})/?");
    private static final int MAX_BYTES = 2 * 1024 * 1024;
    private final String origin;
    private String token;

    static final class Rejected extends IOException {
        final int status;

        Rejected(int status) {
            super("HTTP " + status);
            this.status = status;
        }
    }

    private Gateway(String address) {
        Matcher match = LOCAL.matcher(address.trim());
        if (!match.matches() || Integer.parseInt(match.group(2)) > 65535) {
            throw new IllegalArgumentException("Invalid local endpoint");
        }
        String host = "localhost".equals(match.group(1)) ? "127.0.0.1" : match.group(1);
        origin = "http://" + host + ":" + match.group(2);
    }

    static Gateway pair(String address, String code) throws IOException, JSONException {
        Gateway gateway = new Gateway(address);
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

    private JSONObject request(String method, String route, JSONObject body)
            throws IOException, JSONException {
        URL url = new URL(origin + "/v1" + route);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection(Proxy.NO_PROXY);
        try {
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(5000);
            connection.setReadTimeout(15000);
            connection.setRequestMethod(method);
            connection.setRequestProperty("Accept", "application/json");
            if (token != null) connection.setRequestProperty("Authorization", "Bearer " + token);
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
