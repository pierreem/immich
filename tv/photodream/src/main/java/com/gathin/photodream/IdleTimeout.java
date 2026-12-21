package com.gathin.photodream;

import android.app.AlarmManager;
import android.app.PendingIntent;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.SystemClock;
import android.provider.Settings;

/**
 * Philips (org.droidtv.tv.tptvservice) sets the screensaver's "When to start" (system screen_off_timeout) back
 * to Never at every boot. This puts the chosen minutes back: at boot, then 1 and 3 minutes
 * later, after the firmware's own reset. Needs WRITE_SETTINGS, granted with appops over adb.
 */
public class IdleTimeout extends BroadcastReceiver {
    static final String APPLY = "com.gathin.photodream.APPLY_IDLE";
    private static final long[] LATER_MS = {60_000L, 180_000L};

    @Override
    public void onReceive(Context context, Intent intent) {
        apply(context);
        if (Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            AlarmManager alarms = context.getSystemService(AlarmManager.class);
            for (int i = 0; i < LATER_MS.length && alarms != null; i++) {
                PendingIntent later = PendingIntent.getBroadcast(context, i,
                        new Intent(APPLY).setClass(context, IdleTimeout.class),
                        PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
                alarms.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + LATER_MS[i], later);
            }
        }
    }

    static void apply(Context context) {
        if (!Settings.System.canWrite(context)) return;
        int minutes = Options.load(context).idleMinutes;
        try {
            Settings.System.putInt(context.getContentResolver(), Settings.System.SCREEN_OFF_TIMEOUT, minutes * 60_000);
        } catch (RuntimeException ignored) {
            // Permission taken back: nothing to do.
        }
    }
}
