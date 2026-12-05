#!/usr/bin/env bash
# Decides what Mobile Release may do with the Android bundle: sign it with the Play upload key, and
# send it to Play. It is told only whether each secret is set, never a value.
#
# Environment:
#   DRY_RUN    the dry_run input: true (default) | false
#   REHEARSE   what a dry run does: unsigned (default) | sign | play-draft
#   HAS_ANDROID_KEY_BASE64, HAS_ANDROID_KEY_ALIAS, HAS_ANDROID_KEY_PASSWORD,
#   HAS_ANDROID_KEY_STORE_PASSWORD, HAS_PLAY_SERVICE_ACCOUNT_JSON    true | false
# Writes sign=true|false, play=none|draft|internal, why=<one line> and refused=<one line or empty>
# to $GITHUB_OUTPUT (else stdout).
set -euo pipefail

dry_run="${DRY_RUN:-true}"
rehearse="${REHEARSE:-unsigned}"
case "$rehearse" in
  unsigned | sign | play-draft) ;;
  *)
    echo "::error::rehearse must be unsigned, sign or play-draft."
    exit 1
    ;;
esac

missing_key=""
for name in ANDROID_KEY_BASE64 ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD ANDROID_KEY_STORE_PASSWORD; do
  flag="HAS_$name"
  if [ "${!flag:-}" != "true" ]; then missing_key="$missing_key $name"; fi
done
missing_play=""
if [ "${HAS_PLAY_SERVICE_ACCOUNT_JSON:-}" != "true" ]; then missing_play=" PLAY_SERVICE_ACCOUNT_JSON"; fi
missing="$missing_key$missing_play"
all_five=" ANDROID_KEY_BASE64 ANDROID_KEY_ALIAS ANDROID_KEY_PASSWORD ANDROID_KEY_STORE_PASSWORD PLAY_SERVICE_ACCOUNT_JSON"

sign=false
play=none
refused=""
if [ "$dry_run" = "false" ]; then
  # A release's phone app goes out or the run fails: one that sends nothing must not look green.
  if [ "$missing" = "$all_five" ]; then
    echo "::error::No Play signing or upload secrets in the production Environment, so this release's phone app can't go to Play. Missing:$missing"
    exit 1
  elif [ -n "$missing" ]; then
    echo "::error::The Android release lane is half-configured. Missing:$missing"
    exit 1
  fi
  sign=true
  play=internal
  why="Signing with the Play upload key and sending the bundle to the internal testing track."
elif [ "$rehearse" = "unsigned" ]; then
  why="Dry run: the bundle is built unsigned and nothing is sent to Play. The rehearse input signs it, or commits a Play draft."
  if [ -n "$missing" ] && [ "$missing" != "$all_five" ]; then
    echo "::warning::The Android release lane is half-configured. Missing:$missing"
  fi
elif [ -n "$missing_key" ]; then
  why="Built unsigned, nothing sent to Play: signing needs$missing_key."
  refused="$why"
elif [ "$rehearse" = "sign" ]; then
  sign=true
  why="Dry run: signed with the Play upload key, nothing sent to Play."
elif [ -n "$missing_play" ]; then
  sign=true
  why="Signed, nothing sent to Play: a Play draft needs$missing_play."
  refused="$why"
else
  sign=true
  play=draft
  why="Dry run: signed with the Play upload key and committed to Play as a draft that reaches nobody."
fi

out="${GITHUB_OUTPUT:-}"
emit() {
  if [ -n "$out" ]; then echo "$1" >>"$out"; else echo "$1"; fi
}
emit "sign=$sign"
emit "play=$play"
emit "why=$why"
emit "refused=$refused"
echo "$why"
