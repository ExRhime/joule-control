# Joule Control — Android app

A deluxe old-money shell (racing green, ivory, antique gold, serif,
fade-in animations) around your own joule-control web app. Splash
fades in, setup card, then your app full-screen with a gold progress
bar and fade-in.

- Package: `com.exrhime.joulecontrol` · version 1.0 · min Android 8.0 (API 26), target 14
- APK size: ~17 KB · permissions: internet only

## Install (sideload)

Download `joule-control.apk` from the
[v1.0 release](https://github.com/ExRhime/joule-control/releases/tag/v1.0),
open it on the phone, and allow installs from that app (Chrome/Files)
when Android asks. Then open Joule Control, enter your app address
(e.g. `https://joule-control.you.workers.dev`), tap Enter, and unlock
with your app PIN — the session cookie persists. Long-press anywhere
for Reload / Change app address; the back button navigates inside
the app first.

## Signing

Debug-signed for easy sideloading to family — not a Google Play
build. Play requires your own release keystore (backed up forever),
an AAB, and a developer account ($25) with review; a debug-signed APK
cannot be uploaded to Play. The debug keystore is generated at build
time and never committed, so a rebuilt APK may have a different
signature — Android then requires uninstalling the old app first
(your web app, PIN, and Joule setup are unaffected).

## Rebuild

GitHub Actions builds and publishes the APK automatically on pushes
to `android/**` (see `.github/workflows/build-apk.yml`). Locally you
need JDK 17 plus Android build-tools 34 and platform 34, then:

```sh
bash android/build.sh            # writes android/joule-control.apk
OUT_APK=/path/to/app.apk bash android/build.sh
```

That runs aapt2 → javac → d8 → zipalign → apksigner and verifies the
signature and badging. No Gradle, no AndroidX, one Java Activity.
