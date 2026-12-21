package com.gathin.photodream;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.atomic.AtomicBoolean;

/** Keeps the pictures folder in step with the album chosen for this TV in the Immich settings. */
final class RemoteSync {
    private static final String TOKEN_HEADER = "x-immich-tv-token";
    private static final long MIN_INTERVAL_MS = 10 * 60 * 1000L;
    private static final AtomicBoolean RUNNING = new AtomicBoolean();

    private RemoteSync() {}

    static final class DisconnectedException extends IOException {}

    static void maybeSync(Context context) {
        Context app = context.getApplicationContext();
        TvConnection connection = TvConnection.load(app);
        File folder = pictures(app);
        if (connection == null || folder == null) return;
        SharedPreferences preferences = app.getSharedPreferences("remote_sync", Context.MODE_PRIVATE);
        long now = System.currentTimeMillis();
        long elapsed = now - preferences.getLong("last", 0);
        if (elapsed >= 0 && elapsed < MIN_INTERVAL_MS || !RUNNING.compareAndSet(false, true)) return;
        preferences.edit().putLong("last", now).apply();
        new Thread(() -> {
            try {
                sync(connection, folder);
            } catch (DisconnectedException e) {
                TvConnection.forget(app);
            } catch (Exception ignored) {
                // Offline or server down: the pictures already here keep showing.
            } finally {
                RUNNING.set(false);
            }
        }, "remote-sync").start();
    }

    static void syncNow(Context context) {
        context.getApplicationContext().getSharedPreferences("remote_sync", Context.MODE_PRIVATE)
                .edit().putLong("last", 0).apply();
        maybeSync(context);
    }

    static void deletePictures(Context context) {
        File folder = pictures(context);
        if (folder != null) keepOnly(folder, new HashSet<>());
    }

    static String fileName(String id, String version) {
        String name = "r-" + id + "-" + version + ".jpg";
        if (!Media.image(name)) throw new IllegalArgumentException("Unexpected photo " + id);
        return name;
    }

    static void sync(TvConnection connection, File folder) throws Exception {
        String photosUrl = connection.server + "/api/tv/photos";
        String answer = new String(get(photosUrl, connection.token), StandardCharsets.UTF_8);
        JSONArray photos = new JSONObject(answer).getJSONArray("photos");
        if (!folder.isDirectory() && !folder.mkdirs()) return;
        Set<String> wanted = new HashSet<>();
        for (int i = 0; i < photos.length() && wanted.size() < Media.MAX_FILES; i++) {
            JSONObject photo = photos.getJSONObject(i);
            String id = photo.getString("id");
            String name = fileName(id, photo.getString("version"));
            wanted.add(name);
            File target = new File(folder, name);
            if (target.isFile() && target.length() > 0) continue;
            try {
                save(get(photosUrl + "/" + id, connection.token), target);
            } catch (DisconnectedException e) {
                throw e;
            } catch (IOException ignored) {
                // One missing photo does not stop the others.
            }
        }
        keepOnly(folder, wanted);
    }

    private static void save(byte[] data, File target) throws IOException {
        if (data.length == 0 || data.length > Media.IMAGE_MAX) return;
        File part = new File(target.getParentFile(), "." + target.getName() + ".part");
        try (OutputStream out = new FileOutputStream(part)) {
            out.write(data);
        }
        if (!part.renameTo(target)) part.delete();
    }

    static void keepOnly(File folder, Set<String> wanted) {
        File[] files = folder.listFiles();
        if (files == null) return;
        for (File file : files) {
            if (!wanted.contains(file.getName())) file.delete();
        }
    }

    private static File pictures(Context context) {
        File dir = context.getApplicationContext().getExternalFilesDir(null);
        return dir == null ? null : new File(dir, Media.PICTURES);
    }

    private static byte[] get(String url, String token) throws IOException {
        HttpURLConnection request = (HttpURLConnection) new URL(url).openConnection();
        request.setConnectTimeout(15_000);
        request.setReadTimeout(60_000);
        request.setInstanceFollowRedirects(false);
        request.setRequestProperty(TOKEN_HEADER, token);
        try {
            int status = request.getResponseCode();
            if (status == HttpURLConnection.HTTP_UNAUTHORIZED) throw new DisconnectedException();
            if (status != HttpURLConnection.HTTP_OK) throw new IOException("HTTP " + status);
            try (InputStream in = request.getInputStream(); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                byte[] buffer = new byte[64 * 1024];
                for (int read; (read = in.read(buffer)) > 0; ) {
                    out.write(buffer, 0, read);
                    if (out.size() > Media.IMAGE_MAX) break;
                }
                return out.toByteArray();
            }
        } finally {
            request.disconnect();
        }
    }
}
