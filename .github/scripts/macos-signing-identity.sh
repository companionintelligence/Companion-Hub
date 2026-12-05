#!/usr/bin/env bash
# Picks the identity Desktop Release signs the macOS build with, and says who issued its certificate.
#
# Usage: macos-signing-identity.sh <keychain>
#   APPLE_SIGNING_IDENTITY_SECRET  optional: the identity to use, if the keychain holds it
# Writes APPLE_SIGNING_IDENTITY=<identity> to $GITHUB_ENV.
#
# This repository's logs are public, so every identity and holder name in the keychain is masked
# before anything else is printed.
set -euo pipefail

keychain="${1:?usage: macos-signing-identity.sh <keychain>}"
: "${GITHUB_ENV:?GITHUB_ENV is required}"

identities=()
while IFS= read -r line; do
  if [ -n "$line" ]; then identities+=("$line"); fi
done < <(
  security find-identity -v -p codesigning "$keychain" |
    sed -En 's/^[[:space:]]*[0-9]+\) [A-Fa-f0-9]{40} "(.*)"$/\1/p'
)

if [ "${#identities[@]}" -eq 0 ]; then
  echo "::error::No codesigning identities found in the signing keychain."
  # The count line only: a listing could name whoever holds a certificate.
  security find-identity -v -p codesigning "$keychain" | tail -n 1 || true
  exit 1
fi

for id in "${identities[@]}"; do
  echo "::add-mask::$id"
  holder="${id#*: }"
  holder="${holder% (*)}"
  if [ "${#holder}" -ge 3 ]; then echo "::add-mask::$holder"; fi
done

chosen=""
if [ -n "${APPLE_SIGNING_IDENTITY_SECRET:-}" ]; then
  for id in "${identities[@]}"; do
    if [ "$id" = "$APPLE_SIGNING_IDENTITY_SECRET" ]; then
      chosen="$id"
      break
    fi
  done
  if [ -z "$chosen" ]; then
    echo "::warning::APPLE_SIGNING_IDENTITY secret does not match any imported identity; using best match from keychain"
  fi
fi

if [ -z "$chosen" ]; then
  for id in "${identities[@]}"; do
    case "$id" in
      'Developer ID Application:'*)
        chosen="$id"
        break
        ;;
    esac
  done
fi

if [ -z "$chosen" ]; then
  chosen="${identities[0]}"
fi

echo "Using Apple signing identity: $chosen"
echo "APPLE_SIGNING_IDENTITY=$chosen" >>"$GITHUB_ENV"

# Apple's first Developer ID authority expires, and certificates it issued stop signing, on
# 2027-02-01. Certificates from its G2 authority carry OU=G2 in the issuer. This only warns: the
# build still signs with what the keychain holds, and Gatekeeper is checked after notarization.
case "$chosen" in
  'Developer ID Application:'*) ;;
  *)
    echo "::warning::The signing identity is not a Developer ID Application certificate, so its issuer was not checked."
    exit 0
    ;;
esac

certificate="$(security find-certificate -c "$chosen" -p "$keychain" 2>/dev/null || true)"
issuer="$(printf '%s\n' "$certificate" | openssl x509 -noout -issuer -nameopt RFC2253 2>/dev/null || true)"
if [ -z "$issuer" ]; then
  echo "::warning::Could not read the signing certificate's issuer, so the Developer ID G2 check did not run."
  exit 0
fi
expires="$(printf '%s\n' "$certificate" | openssl x509 -noout -enddate 2>/dev/null || true)"
echo "Signing certificate ${issuer} (${expires:-expiry unknown})"
case "${issuer}," in
  *'OU=G2,'*)
    echo "The certificate comes from Apple's G2 Developer ID authority."
    ;;
  *)
    echo "::warning::The signing certificate was not issued by Apple's G2 Developer ID authority. Certificates from the old authority stop signing on 2027-02-01: create a Developer ID Application certificate with the G2 Sub-CA and replace APPLE_CERTIFICATE and APPLE_CERTIFICATE_PASSWORD."
    ;;
esac
