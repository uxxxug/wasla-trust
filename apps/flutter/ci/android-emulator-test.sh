#!/usr/bin/env bash
# Boots a headless Android emulator (needs /dev/kvm on the runner) and runs the
# on-device integration test. Fails if KVM is missing — never skips.
#
# Fail-fast, never hang: every wait is bounded, the emulator process is checked
# while booting, and its log is printed on any failure. (PR #72 hung for 40 min
# in `adb wait-for-device` with no evidence: the emulator had exited at start.)
set -euo pipefail
test -e /dev/kvm || { echo "::error::/dev/kvm missing: Android emulator cannot run"; exit 1; }
api="${ANDROID_API:-35}"
img="system-images;android-${api};google_apis;x86_64"
sdk="${ANDROID_HOME:?ANDROID_HOME is required}"
boot_timeout="${ANDROID_BOOT_TIMEOUT:-600}"

# The runner image's cmdline-tools/latest predates the SDK XML v4 metadata of
# the current emulator. The old avdmanager writes AVDs under ~/.android/avd
# while the new emulator, with XDG_CONFIG_HOME set (as on GitHub runners),
# looks under $XDG_CONFIG_HOME/.android/avd and exits with "Unknown AVD name".
# Pin one location for both tools and use current cmdline-tools.
export ANDROID_AVD_HOME="${ANDROID_AVD_HOME:-$HOME/.android/avd}"
mkdir -p "$ANDROID_AVD_HOME"
yes | "$sdk/cmdline-tools/latest/bin/sdkmanager" --licenses >/dev/null 2>&1 || true
"$sdk/cmdline-tools/latest/bin/sdkmanager" --install "cmdline-tools;latest" >/dev/null
bin="$sdk/cmdline-tools/latest/bin"
yes | "$bin/sdkmanager" --licenses >/dev/null 2>&1 || true
"$bin/sdkmanager" --install "$img" "emulator" "platform-tools" >/dev/null
echo no | "$bin/avdmanager" create avd -n wasla -k "$img" -d pixel_6 --force >/dev/null
adb="$sdk/platform-tools/adb"
emu="$sdk/emulator/emulator"
"$emu" -list-avds | grep -qx wasla || {
  echo "::error::AVD 'wasla' not visible to the emulator (ANDROID_AVD_HOME=$ANDROID_AVD_HOME)"
  "$emu" -list-avds || true; exit 1; }

dump() { echo "--- emulator.log (tail) ---"; tail -n 200 /tmp/emulator.log || true; }
trap 'rc=$?; [ $rc -ne 0 ] && dump; exit $rc' EXIT

"$emu" -avd wasla -no-window -no-audio -no-boot-anim -no-snapshot \
  -gpu swiftshader_indirect -accel on -memory 3072 >/tmp/emulator.log 2>&1 &
emu_pid=$!
"$adb" start-server >/dev/null
start=$(date +%s)
until [ "$("$adb" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do
  kill -0 "$emu_pid" 2>/dev/null || { echo "::error::emulator exited before boot completed"; exit 1; }
  [ $(( $(date +%s) - start )) -lt "$boot_timeout" ] || {
    echo "::error::emulator did not finish booting within ${boot_timeout}s"; exit 1; }
  sleep 5
done
echo "emulator booted in $(( $(date +%s) - start ))s"
"$adb" shell settings put global window_animation_scale 0
"$adb" shell settings put global transition_animation_scale 0
"$adb" shell settings put global animator_duration_scale 0
flutter devices
flutter test "$@" -d emulator-5554
