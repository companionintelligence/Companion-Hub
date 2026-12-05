#!/usr/bin/env bash
# Finds the App Store distribution identity in a signing keychain.
#
# Usage: ios-signing-identity.sh <keychain>
# Writes identity=<Apple Distribution|iPhone Distribution> to $GITHUB_OUTPUT (else stdout).
# Every identity and holder name in the keychain is masked first: this repository's logs are public.
set -euo pipefail

keychain="${1:?usage: ios-signing-identity.sh <keychain>}"
listing="$(security find-identity -v -p codesigning "$keychain")"

printf '%s\n' "$listing" | sed -n 's/^[^"]*"\(.*\)"[^"]*$/\1/p' | while IFS= read -r name; do
  if [ -z "$name" ]; then continue; fi
  echo "::add-mask::$name"
  holder="${name#*: }"
  holder="${holder% (*)}"
  if [ "${#holder}" -ge 3 ]; then echo "::add-mask::$holder"; fi
done

case "$listing" in
  *'"Apple Distribution: '*) identity="Apple Distribution" ;;
  *'"iPhone Distribution: '*) identity="iPhone Distribution" ;;
  *)
    echo "::error::The signing certificate holds no Apple Distribution identity. A Developer ID certificate signs macOS apps, not iOS ones: set APPLE_DISTRIBUTION_CERTIFICATE and APPLE_DISTRIBUTION_CERTIFICATE_PASSWORD."
    exit 1
    ;;
esac

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "identity=$identity" >>"$GITHUB_OUTPUT"
else
  echo "identity=$identity"
fi
echo "Signing with the $identity identity in the keychain."
