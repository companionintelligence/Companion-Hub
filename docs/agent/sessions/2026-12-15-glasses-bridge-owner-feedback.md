# Glasses bridge owner contract feedback

| Field | Value |
| --- | --- |
| Worksheet | `docs/agent/sessions/2026-12-15-glasses-bridge-owner.md` |
| Date | 2026-12-15 |

The existing verified federated-identity table and install-provenance predicate made the owner lookup narrow. The Marketplace had no subject mapping and still offered a static-token/unauthenticated path, so the Hub and listing changes needed coordinated PRs.

The default Hub login is a separate cookie gate across the Private VPN route. A future checklist should call out app-scoped login disablement and fixed-origin network allowlisting for phone clients before a catalog listing claims sign-in works.
