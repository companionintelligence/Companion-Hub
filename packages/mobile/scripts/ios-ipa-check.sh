#!/usr/bin/env bash
# Checks that a device IPA carries the widget extension inside the app: under the app's id, declared
# as a WidgetKit extension, with a display name and with the app's versions. macOS only (plutil).
#
# Usage: ios-ipa-check.sh <ipa>
set -euo pipefail

ipa="${1:?usage: ios-ipa-check.sh <ipa>}"
work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/ipa-check.XXXXXX")"
trap 'rm -rf "$work"' EXIT

fail() {
  echo "::error::$ipa: $1"
  exit 1
}

unzip -q "$ipa" -d "$work"
app="$(find "$work/Payload" -mindepth 1 -maxdepth 1 -type d -name '*.app')"
if [ -z "$app" ] || [ "$(printf '%s\n' "$app" | wc -l | tr -d ' ')" != "1" ]; then fail "expected one .app in Payload/"; fi
widget="$app/PlugIns/CompanionHubWidgets.appex"
[ -f "$widget/Info.plist" ] || fail "the widget extension (PlugIns/CompanionHubWidgets.appex) is missing"

# A missing key reads as empty, and the comparisons below say which one is wrong.
read_key() { plutil -extract "$2" raw -o - "$1/Info.plist" 2>/dev/null || true; }

app_id="$(read_key "$app" CFBundleIdentifier)"
widget_id="$(read_key "$widget" CFBundleIdentifier)"
[ -n "$app_id" ] || fail "the app has no CFBundleIdentifier"
[ "$widget_id" = "$app_id.widgets" ] || fail "the widget's id is '$widget_id', not '$app_id.widgets'"
point="$(read_key "$widget" NSExtension.NSExtensionPointIdentifier)"
[ "$point" = "com.apple.widgetkit-extension" ] || fail "the widget does not declare the WidgetKit extension point (got '$point')"
[ -n "$(read_key "$widget" CFBundleDisplayName)" ] || fail "the widget has no CFBundleDisplayName, which App Store Connect requires of an extension"
for key in CFBundleShortVersionString CFBundleVersion; do
  in_app="$(read_key "$app" "$key")"
  in_widget="$(read_key "$widget" "$key")"
  if [ -z "$in_app" ] || [ "$in_app" != "$in_widget" ]; then fail "$key is '$in_app' in the app and '$in_widget' in the widget"; fi
done
echo "$app_id $(read_key "$app" CFBundleShortVersionString) ($(read_key "$app" CFBundleVersion)), with widget $widget_id."
