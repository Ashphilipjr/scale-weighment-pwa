package com.example.scaleapp; // Match your MainActivity package

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;

@CapacitorPlugin(name = "ScaleTcp")
public class ScaleTcpPlugin extends Plugin {
    private volatile boolean running = false;
    private Socket socket;
    private Thread readerThread;

    @PluginMethod
    public void connect(PluginCall call) {
        String host = call.getString("host", "192.168.1.251");
        int port = call.getInt("port", 8000);

        disconnectInternal();
        running = true;

        readerThread = new Thread(() -> {
            emitStatus("connecting", "Connecting to " + host + ":" + port);
            try (Socket s = new Socket()) {
                socket = s;
                s.connect(new InetSocketAddress(host, port), 5000);
                s.setSoTimeout(0);
                emitStatus("connected", "Connected to " + host + ":" + port);

                BufferedReader reader = new BufferedReader(
                    new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8)
                );
                String line;
                while (running && (line = reader.readLine()) != null) {
                    String trimmed = line.trim();
                    if (!trimmed.isEmpty()) {
                        JSObject payload = new JSObject();
                        payload.put("raw", trimmed);
                        notifyListeners("scaleData", payload);
                    }
                }
            } catch (Exception e) {
                if (running) {
                    emitStatus("error", e.getMessage() != null ? e.getMessage() : "TCP error");
                }
            } finally {
                socket = null;
                if (!running) {
                    emitStatus("disconnected", "Disconnected");
                }
            }
        });
        readerThread.start();
        call.resolve();
    }

    @PluginMethod
    public void disconnect(PluginCall call) {
        disconnectInternal();
        emitStatus("disconnected", "Disconnected");
        call.resolve();
    }

    private void disconnectInternal() {
        running = false;
        try {
            if (socket != null) socket.close();
        } catch (Exception ignored) {}
        socket = null;
    }

    private void emitStatus(String status, String message) {
        JSObject payload = new JSObject();
        payload.put("status", status);
        payload.put("message", message);
        notifyListeners("scaleStatus", payload);
    }

    @Override
    protected void handleOnDestroy() {
        disconnectInternal();
        super.handleOnDestroy();
    }
}
