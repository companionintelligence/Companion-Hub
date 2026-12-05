#!/usr/bin/env bash
# Selects /Applications/Xcode_<XCODE_VERSION>.app, as GitHub's macOS and xcode-27 runner images name
# them (actions/runner-images). With XCODE_VERSION empty the runner's default Xcode stays.
set -euo pipefail

version="${XCODE_VERSION:-}"
apps="${XCODE_APPS_DIR:-/Applications}"
if [ -n "$version" ]; then
  if ! [[ "$version" =~ ^[0-9]+(\.[0-9]+){0,2}$ ]]; then
    echo "::error::xcode_version must look like 26.6 or 27.2."
    exit 1
  fi
  app="$apps/Xcode_$version.app"
  if [ ! -d "$app" ]; then
    installed="$(find "$apps" -mindepth 1 -maxdepth 1 -name 'Xcode_*.app' | sed 's|.*/||' | sort | tr '\n' ' ')"
    echo "::error::$app is not on this runner. Installed: ${installed:-none}"
    exit 1
  fi
  sudo xcode-select -s "$app/Contents/Developer"
fi
xcodebuild -version
