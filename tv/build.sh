#!/usr/bin/env bash
set -euo pipefail

TV_DIR="$(cd "$(dirname "$0")" && pwd)"
SIGNING_DIR="${SIGNING_DIR:-$TV_DIR/../deploy/guerton}"
KEYSTORE="$SIGNING_DIR/immich-tv.jks"
SIGNING_ENV="$SIGNING_DIR/immich-tv-signing.env"
: "${JAVA_HOME:?Set JAVA_HOME to a JDK 17 or newer}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/Library/Android/sdk}"

if [[ ! -f "$KEYSTORE" ]]; then
  password="$(openssl rand -hex 24)"
  (umask 077 && printf 'RELEASE_KEYSTORE_PASSWORD=%s\nRELEASE_KEY_PASSWORD=%s\nRELEASE_KEY_ALIAS=immich-tv\n' \
    "$password" "$password" > "$SIGNING_ENV")
  STORE_PASSWORD="$password" "$JAVA_HOME/bin/keytool" -genkeypair -keystore "$KEYSTORE" -alias immich-tv \
    -keyalg RSA -keysize 3072 -validity 20000 -dname "CN=Immich TV" \
    -storepass:env STORE_PASSWORD -keypass:env STORE_PASSWORD
fi

set -a
source "$SIGNING_ENV"
set +a
export RELEASE_KEYSTORE_PATH="$KEYSTORE"

cd "$TV_DIR"
./gradlew test assembleRelease
cp app/build/outputs/apk/release/ImmichTV-*.apk "$TV_DIR/../web/static/immich-tv.apk"
