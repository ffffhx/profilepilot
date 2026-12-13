package io.github.profilepilot.phone;

import static org.junit.Assert.*;
import org.json.JSONObject;
import org.junit.Test;
import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

public class PhoneServerTest {
    @Test public void lineReadsBufferedCrLfAndLfWithinLimit() throws Exception {
        byte[] payload = "POST /sync HTTP/1.1\r\nHost: 127.0.0.1\n\r\n".getBytes(StandardCharsets.US_ASCII);
        BufferedInputStream in = new BufferedInputStream(new ByteArrayInputStream(payload), 64);
        assertEquals("POST /sync HTTP/1.1", PhoneServer.line(in));
        assertEquals("Host: 127.0.0.1", PhoneServer.line(in));
        assertEquals("", PhoneServer.line(in));
        assertThrows(EOFException.class, () -> PhoneServer.line(in));
    }

    @Test public void lineRejectsOversizedHeaderLine() {
        byte[] oversized = new byte[PhoneServer.MAX_LINE_BYTES + 2];
        java.util.Arrays.fill(oversized, (byte) 'a');
        oversized[oversized.length - 1] = '\n';
        BufferedInputStream in = new BufferedInputStream(new ByteArrayInputStream(oversized), 8192);
        IOException error = assertThrows(IOException.class, () -> PhoneServer.line(in));
        assertTrue(error.getMessage().contains("Line too large"));
    }

    @Test public void encodeBoundedResponseCapsOversizedPayloads() throws Exception {
        JSONObject small = new JSONObject().put("ok", true).put("value", "hello");
        byte[] smallBytes = PhoneServer.encodeBoundedResponse(small, 1024);
        assertTrue(new JSONObject(new String(smallBytes, StandardCharsets.UTF_8)).getBoolean("ok"));

        String big = "x".repeat(2048);
        JSONObject large = new JSONObject().put("ok", true).put("data", big);
        byte[] bounded = PhoneServer.encodeBoundedResponse(large, 256);
        JSONObject parsed = new JSONObject(new String(bounded, StandardCharsets.UTF_8));
        assertFalse(parsed.getBoolean("ok"));
        assertEquals("PHONE_RESPONSE_TOO_LARGE", parsed.getString("code"));
    }
}
