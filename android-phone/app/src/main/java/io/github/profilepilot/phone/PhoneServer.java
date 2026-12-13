package io.github.profilepilot.phone;

import org.json.JSONObject;
import java.io.*;
import java.net.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.Locale;
import java.util.concurrent.*;

/** ADB forwards to a loopback-only endpoint; no phone LAN listener is opened. */
final class PhoneServer implements Closeable {
    static final int MAX_LINE_BYTES = 8192;
    static final int MAX_HEADER_BYTES = 8192;
    static final int MAX_REQUEST_BODY_BYTES = 32768;
    static final int MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
    private static final int INPUT_BUFFER_BYTES = 8192;
    private static final byte[] RESPONSE_TOO_LARGE_JSON =
        "{\"ok\":false,\"code\":\"PHONE_RESPONSE_TOO_LARGE\",\"error\":\"手机响应超过大小上限，请缩小读取范围\"}"
            .getBytes(StandardCharsets.UTF_8);
    private static final byte[] SERVER_BUSY_JSON =
        "{\"ok\":false,\"code\":\"PHONE_SERVER_BUSY\",\"error\":\"手机服务繁忙，请稍后重试\"}"
            .getBytes(StandardCharsets.UTF_8);

    interface Handler { JSONObject handle(String method, JSONObject body, ControlTiming timing) throws Exception; }
    private final ServerSocket server;
    private final ThreadPoolExecutor workers = new ThreadPoolExecutor(2, 4, 30, TimeUnit.SECONDS, new ArrayBlockingQueue<>(12));
    private final String token;
    private final Handler handler;

    PhoneServer(String token, Handler handler) throws IOException {
        this.token = token; this.handler = handler;
        server = new ServerSocket(); server.setReuseAddress(true); server.bind(new InetSocketAddress(InetAddress.getByName("127.0.0.1"), BuildConfig.COMPANION_PORT));
        Thread accept = new Thread(() -> {
            while (!server.isClosed()) try {
                Socket socket = server.accept();
                ControlTiming timing = new ControlTiming();
                try {
                    workers.execute(() -> serve(socket, timing));
                } catch (RejectedExecutionException error) {
                    logWarning("Phone request rejected: worker queue full");
                    rejectBusy(socket);
                }
            } catch (IOException error) {
                if (!server.isClosed()) logWarning("Phone connection failed: " + error.getClass().getSimpleName());
            }
        }, "phone-control-accept"); accept.setDaemon(true); accept.start();
    }

    private void serve(Socket socket, ControlTiming timing) {
        timing.mark("worker");
        try (socket) {
            socket.setSoTimeout(7000);
            BufferedInputStream input = new BufferedInputStream(socket.getInputStream(), INPUT_BUFFER_BYTES);
            String request = line(input); String authorization = ""; int length = -1, total = request.length();
            while (true) {
                String header = line(input); total += header.length(); if (total > MAX_HEADER_BYTES) throw new IOException("Headers too large"); if (header.isEmpty()) break;
                int colon = header.indexOf(':'); if (colon < 1) throw new IOException("Invalid header");
                String name = header.substring(0, colon).toLowerCase(Locale.ROOT), value = header.substring(colon + 1).trim();
                if (name.equals("authorization")) authorization = value;
                if (name.equals("content-length")) { if (length != -1) throw new IOException("Duplicate length"); length = Integer.parseInt(value); }
                if (name.equals("transfer-encoding")) throw new IOException("Chunked requests unsupported");
            }
            timing.mark("headersRead");
            JSONObject response;
            if (!MessageDigest.isEqual(("Bearer " + token).getBytes(StandardCharsets.UTF_8), authorization.getBytes(StandardCharsets.UTF_8))) {
                response = new JSONObject().put("ok", false).put("code", "PAIRING_REQUIRED").put("error", "请在手机 App 中确认电脑配对");
            } else {
                if (!request.matches("POST /[a-z][a-z-]{0,63} HTTP/1\\.[01]") || length < 0 || length > MAX_REQUEST_BODY_BYTES) throw new IOException("Invalid request");
                byte[] bytes = new byte[length]; int offset = 0;
                while (offset < length) { int count = input.read(bytes, offset, length - offset); if (count < 0) throw new IOException("Incomplete body"); offset += count; }
                timing.mark("bodyRead");
                String method = request.split(" ")[1].substring(1);
                JSONObject body = new JSONObject(new String(bytes, StandardCharsets.UTF_8));
                String op = body.optString("op", "");
                JSONObject action = body.optJSONObject("action");
                if (method.equals("action") && action != null && action.optString("kind").equals("screenshot")) op = "screenshot";
                timing.operation(method, op); timing.mark("read");
                try { response = handler.handle(method, body, timing); }
                catch (Exception error) { response = new JSONObject().put("ok", false).put("code", "PHONE_ERROR").put("error", error.getMessage() == null ? "手机未完成请求" : error.getMessage()); }
            }
            timing.mark("handled");
            byte[] bytes = encodeBoundedResponse(response, MAX_RESPONSE_BYTES);
            timing.mark("encoded");
            writeJsonResponse(socket.getOutputStream(), "200 OK", bytes);
            timing.mark("written");
        } catch (EOFException | SocketTimeoutException error) {
            logWarning("Phone request closed: " + error.getClass().getSimpleName());
        } catch (Exception error) {
            // Log only exception type to avoid leaking headers, tokens, or request body.
            logWarning("Phone request failed: " + error.getClass().getSimpleName());
        } finally {
            timing.finish();
        }
    }

    static byte[] encodeBoundedResponse(JSONObject response, int maxBytes) {
        if (response == null) {
            return "{\"ok\":false,\"code\":\"PHONE_ERROR\",\"error\":\"手机未返回响应\"}".getBytes(StandardCharsets.UTF_8);
        }
        try {
            String serialized = response.toString();
            if (serialized.length() <= maxBytes) {
                byte[] bytes = serialized.getBytes(StandardCharsets.UTF_8);
                if (bytes.length <= maxBytes) return bytes;
            }
            logWarning("Phone response exceeded max bytes (" + maxBytes + ")");
        } catch (OutOfMemoryError error) {
            logWarning("Phone response serialization OOM");
        }
        return RESPONSE_TOO_LARGE_JSON;
    }

    static String line(InputStream input) throws IOException {
        byte[] buffer = new byte[256];
        int size = 0;
        while (size < MAX_LINE_BYTES) {
            int value = input.read();
            if (value < 0) throw new EOFException();
            if (value == '\n') {
                if (size > 0 && buffer[size - 1] == '\r') size--;
                return new String(buffer, 0, size, StandardCharsets.US_ASCII);
            }
            if (size == buffer.length) {
                buffer = Arrays.copyOf(buffer, Math.min(MAX_LINE_BYTES, buffer.length * 2));
            }
            buffer[size++] = (byte) value;
        }
        throw new IOException("Line too large");
    }

    private static void writeJsonResponse(OutputStream output, String status, byte[] bytes) throws IOException {
        output.write(("HTTP/1.1 " + status + "\r\nContent-Type: application/json; charset=utf-8\r\nCache-Control: no-store\r\nConnection: close\r\nContent-Length: " + bytes.length + "\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        output.write(bytes);
        output.flush();
    }

    private static void rejectBusy(Socket socket) {
        try (socket) {
            socket.setSoTimeout(500);
            writeJsonResponse(socket.getOutputStream(), "503 Service Unavailable", SERVER_BUSY_JSON);
        } catch (IOException error) {
            logWarning("Phone busy rejection write failed: " + error.getClass().getSimpleName());
        }
    }

    private static void logWarning(String message) {
        try {
            android.util.Log.w("ProfilePilot", message);
        } catch (RuntimeException ignored) {
            // android.util.Log stub throws in pure JVM unit tests.
        }
    }

    @Override public void close() throws IOException { server.close(); workers.shutdownNow(); }
}
