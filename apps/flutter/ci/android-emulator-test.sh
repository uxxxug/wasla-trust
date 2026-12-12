#!/usr/bin/env bash
# Boots a headless Android emulator (needs /dev/kvm on the runner) and runs the
# on-device integration test. Fails if KVM is missing — never skips.
set -euo pipefail
test -e /dev/kvm || { echo "::error::/dev/kvm missing: Android emulator cannot run"; exit 1; }
api="${ANDROID_API:-35}"
img="system-images;android-${api};google_apis;x86_64"
sdk="${ANDROID_HOME:?ANDROID_HOME is required}"
bin="$sdk/cmdline-tools/latest/bin"
yes | "$bin/sdkmanager" --licenses >/dev/null || true
"$bin/sdkmanager" --install "$img" "emulator" "platform-tools" >/dev/null
echo no | "$bin/avdmanager" create avd -n wasla -k "$img" --force >/dev/null
"$sdk/emulator/emulator" -avd wasla -no-window -no-audio -no-boot-anim -gpu swiftshader_indirect -no-snapshot >/tmp/emulator.log 2>&1 &
"$sdk/platform-tools/adb" wait-for-device
until [ "$("$sdk/platform-tools/adb" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do sleep 5; done
"$sdk/platform-tools/adb" shell settings put global window_animation_scale 0
"$sdk/platform-tools/adb" shell settings put global transition_animation_scale 0
"$sdk/platform-tools/adb" shell settings put global animator_duration_scale 0
flutter devices
flutter test "$@" -d emulator-5554
