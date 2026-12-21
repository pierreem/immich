#!/usr/bin/env bash
set -euo pipefail

TV="${1:?Usage: install.sh <tv-ip>[:port]}"
[[ "$TV" == *:* ]] || TV="$TV:5555"
APK="$(cd "$(dirname "$0")" && pwd)/../web/static/immich-tv.apk"
ADB="${ADB:-$HOME/Library/Android/sdk/platform-tools/adb}"
APP=co.guerton.photostv

"$ADB" connect "$TV"
"$ADB" -s "$TV" install -r "$APK"
"$ADB" -s "$TV" shell appops set "$APP" WRITE_SETTINGS allow
"$ADB" -s "$TV" shell settings put secure screensaver_components "$APP/com.gathin.photodream.PhotoDream"
"$ADB" -s "$TV" shell am start -n "$APP/nl.giejay.android.tv.immich.MainActivity"
