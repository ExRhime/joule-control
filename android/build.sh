#!/usr/bin/env bash
# Build joule-control.apk without Gradle: aapt2 -> javac -> d8 -> zipalign -> apksigner.
# Works locally (SDK under ~/workspace/android-sdk) and in GitHub Actions
# (ANDROID_HOME / JAVA_HOME set by the runner). Override output with OUT_APK.
set -e
PROJ="$(cd "$(dirname "$0")" && pwd)"
SDK="${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/workspace/android-sdk}}"
if [ -z "$JAVA_HOME" ] && [ -d "$HOME/workspace/android-sdk/jdk17" ]; then
  export JAVA_HOME="$HOME/workspace/android-sdk/jdk17"
fi
[ -n "$JAVA_HOME" ] && export PATH="$JAVA_HOME/bin:$PATH"
BT="$SDK/build-tools/34.0.0"
AJAR="$SDK/platforms/android-34/android.jar"
OUT="$PROJ/build"
OUT_APK="${OUT_APK:-$PROJ/joule-control.apk}"
rm -rf "$OUT" && mkdir -p "$OUT/gen" "$OUT/classes" "$OUT/dex"
cd "$PROJ"
"$BT/aapt2" compile --dir app/src/main/res -o "$OUT/res.zip"
"$BT/aapt2" link -o "$OUT/unsigned.apk" -I "$AJAR" --manifest app/src/main/AndroidManifest.xml --java "$OUT/gen" --min-sdk-version 26 --target-sdk-version 34 --version-code 1 --version-name 1.0 "$OUT/res.zip"
javac -encoding UTF-8 -source 17 -target 17 -cp "$AJAR" -d "$OUT/classes" $(find app/src/main/java "$OUT/gen" -name '*.java')
"$BT/d8" --lib "$AJAR" --min-api 26 --output "$OUT/dex" $(find "$OUT/classes" -name '*.class')
cd "$OUT" && zip -q unsigned.apk -j dex/classes.dex
"$BT/zipalign" -f 4 unsigned.apk aligned.apk
# Debug signing key: generated if absent, never committed (see .gitignore).
if [ ! -f "$PROJ/debug.keystore" ]; then
  keytool -genkeypair -keystore "$PROJ/debug.keystore" -storepass android -keypass android -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Joule Control,C=US"
fi
mkdir -p "$(dirname "$OUT_APK")"
"$BT/apksigner" sign --ks "$PROJ/debug.keystore" --ks-pass pass:android --key-pass pass:android --out "$OUT_APK" aligned.apk
"$BT/apksigner" verify --print-certs "$OUT_APK" | head -5
"$BT/aapt" dump badging "$OUT_APK" | head -8
ls -lh "$OUT_APK"
