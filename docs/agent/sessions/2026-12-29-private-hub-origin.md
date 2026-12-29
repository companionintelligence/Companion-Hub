# Private Hub origin

## Goal

Keep a paired Hub reachable from Portal on install and upgrade without publishing its API to the LAN.

## Changes

- [Compose tests](../../../packages/backend/src/tests/edge-network-compose.test.ts) check the internal bridge, reserved addresses, connector mapping and host bindings in both stack files.
- [Upgrade tests](../../../packages/backend/src/modules/docker/__tests__/tunnel-origin.test.ts) exercise a replaced connector, a replaced Hub, custom routing and cleanup.
- [CLI tests](../../../scripts/__tests__/hub-api-publish.test.ts) cover address selection and migration of the shipped binding. Desktop also derives the host address at startup.

## Verification and feedback

A Docker fixture used unprivileged HTTP processes for the Hub and connector. A plain Compose merge kept the gateway as a second answer. The replacement overlay left one private origin and retained unrelated hosts. Recreating a Hub can lose the runtime network attachment, so registration checks it at startup and retries failed migrations.

The fixture verifies local routing. A production readiness check also needs the live public URL and a fresh accepted check-in. See [Portal check-in](../../portal-check-in.md).
