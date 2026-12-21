#!/usr/bin/env bash
set -euxo pipefail
SDK="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
yes | "$SDK" --licenses >/dev/null || true
"$SDK" --list_installed | head -40 || true
"$SDK" "platforms;android-37.0" "build-tools;37.0.0" "ndk;28.2.13676358" || \
"$SDK" "platforms;android-37" "build-tools;37.0.0" "ndk;28.2.13676358" || \
"$SDK" "platforms;android-36" "build-tools;36.0.0" "ndk;28.2.13676358"
export NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
export ANDROID_NDK_ROOT="$NDK_HOME"
chmod +x src-tauri/gen/android/gradlew || true
npm ci
npm run build:renderer
npx tauri android build --apk --target aarch64
mkdir -p dist
cp "$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' | head -1)" dist/xuyu-arm64.apk
ls -lh dist/
# ci trigger 1797853203
