# Immich TV

Android TV app for this Immich fork: browse the photos of an account, and show an album as the screensaver.

## Connect a TV

1. Install the app from **Account settings → TV**, or open `https://<server>/immich-tv.apk` on the TV.
2. Open it and choose the sign-in with a phone.
3. Scan the QR code, choose the album, and confirm.

The TV gets a read-only API key. Disconnecting the TV in the settings deletes the key; the screensaver then removes the
photos it downloaded.

The server is `pairing_server` in `app/src/main/res/values/strings.xml`.

## Build and install

`JAVA_HOME=<JDK 17+> ./build.sh` runs the tests, builds the signed APK and puts it in `web/static/immich-tv.apk`, which the
next deployment publishes. The first run creates the signing key next to the deployment files, outside git. Back it up:
without it, installed apps cannot be updated.

`./install.sh <tv-ip>` installs the APK over ADB and makes the album the screensaver.

## Origin and licenses

- The app and `mediaslider/` come from [giejay/Immich-Android-TV](https://github.com/giejay/Immich-Android-TV), commit
  `def2530fa6bf31cef9e845b98a57746061008df8`: [GPL-3.0](LICENSE), and [Apache-2.0](mediaslider/LICENSE.md) for
  `mediaslider/`. Changes: pairing with this Immich server instead of an external service, no Firebase, no analytics, no
  donations, no demo account.
- `photodream/` comes from the photo screensaver of [cleanyourtv](https://github.com/Gathin23/cleanyourtv):
  [MIT](photodream/LICENSE). Changes: photos come from the album chosen on Immich.
