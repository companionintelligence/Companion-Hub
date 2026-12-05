#!/usr/bin/env bash
# What mobile-build.yml's iOS device job may do in this run.
#
# In (environment):
#   IOS_RELEASE   the dispatch input: dry-run (default) | sign | sign-and-upload
#   RELEASE_REF   the ref being built; an upload runs from dev only
#   HAS_<SECRET>  "true" when that production secret is set. This script never sees a value.
# Out (to $GITHUB_OUTPUT, else stdout):
#   sign=true|false     sign the IPA for App Store Connect
#   upload=true|false   then send it there
#   why=...             one line for the run summary
#   refused=...         set when the run was asked for something it cannot do. The device job fails
#                       on it after the build, so what it could build is still in the artifacts.
set -euo pipefail

mode="${IOS_RELEASE:-dry-run}"
case "$mode" in
  dry-run | sign | sign-and-upload) ;;
  *)
    echo "::error::ios_release must be dry-run, sign or sign-and-upload."
    exit 1
    ;;
esac

# An upload hands this ref's code to TestFlight testers, as a Play upload does (mobile-release.yml).
if [ "$mode" = "sign-and-upload" ] && [ "${RELEASE_REF:-}" != "refs/heads/dev" ]; then
  echo "::error::An App Store Connect upload runs from dev only, not ${RELEASE_REF:-an unknown ref}. From a branch, dispatch with ios_release=sign or dry-run."
  exit 1
fi

has() {
  local name="HAS_$1"
  [ "${!name:-false}" = "true" ]
}

missing=""
need() {
  if ! has "$1"; then missing="${missing:+$missing, }$1"; fi
}

# The certificate is APPLE_DISTRIBUTION_CERTIFICATE when either half of that pair is set, else
# APPLE_CERTIFICATE, which Desktop Release signs macOS with.
if has APPLE_DISTRIBUTION_CERTIFICATE || has APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD; then
  need APPLE_DISTRIBUTION_CERTIFICATE
  need APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD
else
  need APPLE_CERTIFICATE
  need APPLE_CERTIFICATE_PASSWORD
fi
need APPLE_PROVISIONING_PROFILE_BASE64
need APPLE_WIDGET_PROVISIONING_PROFILE_BASE64
need APPLE_TEAM_ID
signing_missing="$missing"

missing=""
need APPSTORE_API_KEY_ID
need APPSTORE_API_ISSUER_ID
need APPSTORE_API_PRIVATE_KEY_BASE64
upload_missing="$missing"

sign=false
upload=false
refused=""
if [ "$mode" = "dry-run" ]; then
  why="Dry run (ios_release=dry-run): the device IPA is built unsigned."
  if [ -n "$signing_missing" ]; then why="$why Signing would also need these production secrets: $signing_missing."; fi
elif [ -n "$signing_missing" ]; then
  why="Built unsigned: signing needs these production Environment secrets: $signing_missing."
  refused="ios_release=$mode was asked for, but these production Environment secrets are missing: $signing_missing. The unsigned IPA is in this run's artifacts."
else
  sign=true
  if [ "$mode" = "sign" ]; then
    why="Signed for App Store Connect and not uploaded (ios_release=sign)."
  elif [ -n "$upload_missing" ]; then
    why="Signed for App Store Connect and not uploaded: the upload needs $upload_missing."
    refused="ios_release=sign-and-upload was asked for, but these production Environment secrets are missing: $upload_missing. The signed IPA is in this run's artifacts."
  else
    upload=true
    why="Signed for App Store Connect, to be uploaded there for TestFlight. Nothing is submitted for review."
  fi
fi

emit() {
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    printf '%s\n' "$1" >>"$GITHUB_OUTPUT"
  else
    printf '%s\n' "$1"
  fi
}
emit "sign=$sign"
emit "upload=$upload"
emit "why=$why"
emit "refused=$refused"
echo "::notice::$why"
