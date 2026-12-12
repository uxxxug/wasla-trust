#!/usr/bin/env bash
# Installs the pinned Flutter SDK (apps/flutter/FLUTTER_VERSION) from the
# official repository tag into $RUNNER_TOOL_CACHE (or ~/flutter-sdk) and puts
# it on PATH via $GITHUB_PATH. No third-party action.
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
version="$(tr -d '[:space:]' < "$here/FLUTTER_VERSION")"
root="${RUNNER_TOOL_CACHE:-$HOME}"
# Git Bash on Windows: use a POSIX path inside this script, a Windows path for
# $GITHUB_PATH (later pwsh steps then resolve flutter.bat).
if command -v cygpath >/dev/null 2>&1; then root="$(cygpath -u "$root")"; fi
dest="$root/flutter-$version"
if [ ! -x "$dest/bin/flutter" ]; then
  git clone --quiet --depth 1 --branch "$version" https://github.com/flutter/flutter.git "$dest"
fi
if command -v cygpath >/dev/null 2>&1; then
  cygpath -w "$dest/bin" >> "${GITHUB_PATH:-/dev/null}"
else
  echo "$dest/bin" >> "${GITHUB_PATH:-/dev/null}"
fi
export PATH="$dest/bin:$PATH"
flutter config --no-analytics >/dev/null
dart --disable-analytics >/dev/null 2>&1 || true
flutter --version
