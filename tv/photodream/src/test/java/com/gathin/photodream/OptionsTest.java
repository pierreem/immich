package com.gathin.photodream;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import android.content.SharedPreferences;

import org.junit.Test;

import java.lang.reflect.Proxy;
import java.util.HashMap;
import java.util.Map;

public class OptionsTest {
    @Test public void plainSlideshowByDefault() {
        Options options = new Options(preferences(new HashMap<>()));
        assertEquals(20, options.secondsPerPicture);
        assertEquals(10, options.idleMinutes);
        assertTrue(options.animation);
        assertFalse(options.clock);
        assertFalse(options.prints);
        assertFalse(options.weather);
    }

    @Test public void savedSettingsWin() {
        Map<String, Object> saved = new HashMap<>();
        saved.put(Options.SECONDS_PER_PICTURE, 60);
        saved.put(Options.IDLE_MINUTES, 5);
        saved.put(Options.CLOCK, true);
        Options options = new Options(preferences(saved));
        assertEquals(60, options.secondsPerPicture);
        assertEquals(5, options.idleMinutes);
        assertTrue(options.clock);
    }

    private static SharedPreferences preferences(Map<String, Object> saved) {
        return (SharedPreferences) Proxy.newProxyInstance(SharedPreferences.class.getClassLoader(),
                new Class<?>[]{SharedPreferences.class},
                (proxy, method, args) -> saved.getOrDefault((String) args[0], args[1]));
    }
}
