package com.gathin.photodream;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Rule;
import org.junit.Test;
import org.junit.rules.TemporaryFolder;

import java.io.File;
import java.util.Collections;

public class RemoteSyncTest {
    private static final String ID = "6f1c2f0e-3f6f-4b57-9a3e-1f2d3c4b5a69";

    @Rule public TemporaryFolder tmp = new TemporaryFolder();

    @Test public void namesPhotosSoThatTheSlideshowShowsThem() {
        String name = RemoteSync.fileName(ID, "1797865200000");
        assertEquals("r-" + ID + "-1797865200000.jpg", name);
        assertTrue(Media.image(name));
    }

    @Test public void refusesNamesOutsideTheFolder() {
        assertThrows(IllegalArgumentException.class, () -> RemoteSync.fileName("../../secret", "1"));
    }

    @Test public void removesPhotosNoLongerInTheAlbum() throws Exception {
        File folder = tmp.newFolder();
        for (String name : new String[]{"r-old-1.jpg", "r-kept-1.jpg", ".r-new-1.jpg.part"}) {
            assertTrue(new File(folder, name).createNewFile());
        }
        RemoteSync.keepOnly(folder, Collections.singleton("r-kept-1.jpg"));
        assertArrayEquals(new String[]{"r-kept-1.jpg"}, folder.list());
    }
}
