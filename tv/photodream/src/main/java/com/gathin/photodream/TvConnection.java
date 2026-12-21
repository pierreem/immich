package com.gathin.photodream;

import android.content.Context;
import android.content.SharedPreferences;

public final class TvConnection {
    private static final String SERVER = "server";
    private static final String TOKEN = "token";

    final String server;
    final String token;

    private TvConnection(String server, String token) {
        this.server = server;
        this.token = token;
    }

    public static void connect(Context context, String server, String token) {
        preferences(context).edit().putString(SERVER, server).putString(TOKEN, token).apply();
        RemoteSync.syncNow(context);
    }

    public static void forget(Context context) {
        preferences(context).edit().clear().apply();
        RemoteSync.deletePictures(context);
    }

    static TvConnection load(Context context) {
        SharedPreferences saved = preferences(context);
        String server = saved.getString(SERVER, null);
        String token = saved.getString(TOKEN, null);
        return server == null || token == null ? null : new TvConnection(server, token);
    }

    private static SharedPreferences preferences(Context context) {
        return context.getApplicationContext().getSharedPreferences("tv_connection", Context.MODE_PRIVATE);
    }
}
