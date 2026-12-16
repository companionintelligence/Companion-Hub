# Glasses bridge owner contract feedback

| Field | Value |
| --- | --- |
| Worksheet | `docs/agent/sessions/2026-12-15-glasses-bridge-owner.md` |
| Date | 2026-12-15 |

The existing verified federated-identity table and install-provenance predicate made the owner lookup narrow. The Marketplace had no subject mapping and still offered a static-token/unauthenticated path, so the Hub and listing changes needed coordinated PRs.

Private VPN Serve bypasses Traefik's forward-auth check. The bridge requires a Public web route with Hub login enabled, an owner-bound `ci-even` bearer check on every request, and a fixed HTTPS origin on the packaged phone network allowlist. Keep the catalog listing quarantined until its image and route are verified.
