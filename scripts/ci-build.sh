#!/usr/bin/env bash
set -uo pipefail
exec > >(tee /tmp/ci.log) 2>&1
set -x
fail() {
  echo "::error::CI failed, last log lines:"
  tail -60 /tmp/ci.log | while IFS= read -r l; do echo "::error::$l"; done
  exit 1
}
trap fail ERR
set -e
SDK="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
yes | "$SDK" --licenses >/dev/null || true
"$SDK" "platforms;android-37.0" "build-tools;37.0.0" "ndk;28.2.13676358" || \
"$SDK" "platforms;android-37" "build-tools;37.0.0" "ndk;28.2.13676358" || \
"$SDK" "platforms;android-36" "build-tools;36.0.0" "ndk;28.2.13676358"
export NDK_HOME="$ANDROID_HOME/ndk/28.2.13676358"
export ANDROID_NDK_ROOT="$NDK_HOME"
chmod +x src-tauri/gen/android/gradlew || true
npm ci
npm install --no-save @tauri-apps/cli-linux-x64-gnu || true
npm run build:renderer
npx tauri android build --apk --target aarch64
mkdir -p dist
cp "$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' | head -1)" dist/xuyu-arm64.apk
ls -lh dist/
