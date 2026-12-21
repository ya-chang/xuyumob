#!/usr/bin/env bash
set -euxo pipefail
export NDK_HOME="${NDK_HOME:-$ANDROID_HOME/ndk/28.2.13676358}"
export ANDROID_NDK_ROOT="$NDK_HOME"
chmod +x src-tauri/gen/android/gradlew || true
npm ci
npm run build:renderer
npx tauri android build --apk --target aarch64
mkdir -p dist
cp "$(find src-tauri/gen/android/app/build/outputs/apk -name '*.apk' | head -1)" dist/xuyu-arm64.apk
ls -lh dist/
