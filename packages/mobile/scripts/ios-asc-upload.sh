#!/usr/bin/env bash
# Sends the archive of a signed build to App Store Connect with xcodebuild's own upload export
# (altool --upload-app is deprecated). It lands in TestFlight; nothing is submitted for review.
#
# Usage: ios-asc-upload.sh <tauri apple build dir> <ExportOptions.plist with destination upload>
# In (environment): ASC_KEY_ID, ASC_ISSUER_ID, ASC_KEY_BASE64 (an App Store Connect API key).
set -euo pipefail

build_dir="${1:?usage: ios-asc-upload.sh <build dir> <export options>}"
options="${2:?usage: ios-asc-upload.sh <build dir> <export options>}"
key_id="${ASC_KEY_ID:?ASC_KEY_ID is not set}"
issuer="${ASC_ISSUER_ID:?ASC_ISSUER_ID is not set}"
key_base64="${ASC_KEY_BASE64:?ASC_KEY_BASE64 is not set}"
unset ASC_KEY_ID ASC_ISSUER_ID ASC_KEY_BASE64

archive="$(find "$build_dir" -maxdepth 3 -type d -name '*.xcarchive')"
if [ -z "$archive" ] || [ "$(printf '%s\n' "$archive" | wc -l | tr -d ' ')" != "1" ]; then
  echo "::error::Expected one .xcarchive under $build_dir."
  exit 1
fi

work="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/asc.XXXXXX")"
trap 'rm -rf "$work"' EXIT
key="$work/AuthKey.p8"
(
  umask 077
  printf '%s' "$key_base64" | base64 --decode >"$key"
)
unset key_base64

xcodebuild -exportArchive \
  -archivePath "$archive" \
  -exportOptionsPlist "$options" \
  -exportPath "$work/export" \
  -allowProvisioningUpdates \
  -authenticationKeyPath "$key" \
  -authenticationKeyID "$key_id" \
  -authenticationKeyIssuerID "$issuer"
echo "Uploaded to App Store Connect. It appears in TestFlight once Apple has processed it."
