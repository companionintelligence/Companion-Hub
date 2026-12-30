# Portal check-in and registration health

A registered Hub checks in with Companion Portal to confirm that Portal still accepts its device key. This page covers when the check-in runs, how the Hub reads Portal's answer, how to look at registration health without sending a check-in, and what to do when Portal rejects a Hub.

## How the public address reaches the Hub

Pair the Hub with Portal to enable its Cloudflare tunnel. The connector reaches the Hub on port 5002 over a private Docker bridge called `ci-hub_origin`. Only the connector maps `host.docker.internal` to that private Hub address. Traefik still serves application hostnames over the edge network. The Hub's sign-in limit tells visitors apart by the address Cloudflare names, which it believes from the connector's address on that bridge. You can leave port 5002 closed to the LAN.

A new desktop or CLI installation publishes the API on loopback. On Linux with a local Docker engine and an active Tailscale interface, it also publishes on that interface's IPv4 address. Changing the host port does not change the tunnel's internal port.

When a paired Hub starts with an older stack file, it can update just the connector and attach the running Hub to the private bridge. The host installer controls existing published ports. Updating only a container image leaves the host's bindings in place. Use the current desktop app or the current installed `cihub up` with the new image to migrate the original wildcard binding. Custom mappings remain the operator's responsibility. If the private subnet overlaps another network, set the four `HUB_ORIGIN_*` values together in the stack environment and recreate the Hub and connector.

Check the public hostname at `/api/health/live` and `/api/registration/phase`. Portal records the most recent phase the Hub sent, so a successful public probe can appear on the next check-in. An unpaired Hub stays private.

Coverage includes [the installed stack definitions](../packages/backend/src/tests/edge-network-compose.test.ts), [connector upgrades](../packages/backend/src/modules/docker/__tests__/tunnel-origin.test.ts) and [host bindings](../scripts/__tests__/hub-api-publish.test.ts).

## When a Hub checks in

The Hub sends `POST /api/devices/check-in` with its device key in `x-device-key`:

- About 10 seconds after boot, then every 15 minutes. A tick sends nothing when another check-in ran in the last 14½ minutes, so on a Hub whose status report runs the report's check-in is the only one. The longest gap between check-ins is just under 30 minutes.
- Whenever something reads the live registration status, at most once every 30 seconds. That includes `GET /api/registration/status`, the marketplace routes behind `RegistrationGuard`, the MCP registration tool, app rehydration, and the status report that writes `CI_HUB_STATUS.md`. On the fleet, check-ins landed every 15 minutes, in step with that report.

Each accepted check-in updates the device's `last_seen` in Portal. Portal's organization status report marks a device stale after 3 hours without one.

Reading `GET /api/registration/status` is therefore not a passive observation. It can send a check-in, which changes `last_seen`, and it can change the phase.

After each accepted check-in, the Hub probes its own public URL with `GET https://<hub hostname>/api/health/live`, and only a 2xx counts. The probe asks the zone's authoritative nameservers before the Hub's own resolver, so a cached NXDOMAIN on the Hub's network neither blocks it nor gets planted by it:

- A `locally_ready` Hub whose URL answers becomes `publicly_ready`.
- A `publicly_ready` Hub whose URL has failed every probe for 10 minutes becomes `degraded` with `tunnel_unreachable`. The next accepted check-in returns it to `locally_ready`, and the probe promotes it again once the URL answers.

## Read registration health without checking in

`GET /api/registration/phase` returns the phase, the degraded reasons, and the outcome of the last check-in this Hub process sent. It reads memory only and never contacts Portal. Like `status`, it needs no authentication.

```json
{
  "phase": "degraded",
  "degradedReasons": ["portal_rejected"],
  "registered": true,
  "lastCheckIn": {
    "at": "2026-09-17T09:15:00.552Z",
    "httpStatus": 401,
    "code": "UNAUTHORIZED",
    "error": "HTTP 401: Invalid Device Key"
  },
  "consecutiveCheckInFailures": 0
}
```

Right after the Hub starts, both routes say `"phase": "starting"` until the Hub has read its registration back from its database, or found it has none. A paired Hub whose tunnel token file is missing writes the token back and restarts `cloudflared` first, so this can last a few seconds. A database the Hub can't read keeps it there until a read gets through. It is not a phase the Hub stores. The UI waits on it and Start fresh is refused until it ends. Before, the Hub said `unregistered` all that time and an open page signed out and went to pairing (#2590). `cihub doctor` shows it as pending and `cihub register` waits up to a minute for it to end. The pairing page says the Hub is taking long after 30 seconds.

`lastCheckIn` is `null` until the process sends its first check-in, so it is empty for a few seconds after a restart. `httpStatus` is `null` when no response arrived, and then `error` says why: for example `getaddrinfo ENOTFOUND <portal-host>`, or, when none of Portal's addresses accepted the connection, each address and its reason, such as `ETIMEDOUT 192.0.2.10:443, ENETUNREACH [2001:db8::10]:443`.

`cihub doctor` reads this route and prints two lines:

| Line | Fails doctor when |
| --- | --- |
| `Registration` | The Hub is `degraded` for a reason only pairing clears: `portal_rejected` or `tunnel_token_missing` |
| `Portal check-in` | Never on its own. It shows the HTTP status, Portal's code and error, and how long ago the check-in ran. If Portal refused the device key but the Hub hasn't confirmed the rejection yet, the line says so |

`cloud_validation_failed` and `tunnel_unreachable` are notes, because both can clear without anyone acting.

## How the Hub reads Portal's answer

The rules follow what CI-Portal implements in `deviceAuthMiddleware.ts` and `CheckIn.ts`. The classifier is `packages/backend/src/modules/registration/check-in-response.ts`.

| Portal answer | Cause | Hub response |
| --- | --- | --- |
| `2xx` | Portal accepts the key | Clears `degraded`, if set |
| `401` with a JSON body | No live device holds the key: the device was removed, an owner or admin re-registered it (status `inactive`), or a later pairing rotated the key. Portal also sends this answer when it can't read its device table | A rejection. See below |
| `403` with a JSON `error` | The key belongs to a different `device_id` than the one this Hub resolved | A rejection |
| `400` with code `DEVICE_NOT_ACTIVE` | The device row disappeared after authentication, or Portal couldn't read it | A rejection, and the only one that clears the registration. See below |
| `400` with any other body | Portal refused a field in the check-in body | Transient failure, logged as a schema mismatch |
| Anything else, a non-JSON `401` or `403`, or no response | Portal is unavailable, rate limiting, or something in front of it answered | Transient failure. Three in a row set `cloud_validation_failed` |

`DEVICE_NOT_ACTIVE` is the exception to the wait below. It is coded, it names the device rather than the key, and it is what a person removing this Hub from their account in Portal produces, so the Hub clears its local registration at once and the Settings removal watch reports `removed`. Every other rejection waits.

A rejection sets `degraded` with `portal_rejected` only when Portal is still rejecting the key 10 minutes after the first rejection, with no accepted check-in in between. Until then, each rejection counts as a transient failure, and `lastCheckIn` shows it. The wait exists because CI-Portal's `deviceAuthMiddleware` answers `401 Invalid Device Key` both when no device holds the key and when `DeviceService.findByApiKey` fails to read the database. Without the wait, a short Portal database outage would tell the owner of every Hub that checked in during it to pair again. A removal doesn't clear on its own: the five fleet Hubs described below had been rejected for between one day and a week. At the fleet's 15-minute check-in interval, the second rejected check-in confirms the rejection.

Apart from `DEVICE_NOT_ACTIVE`, a check-in never deletes the registration. The tunnel token authenticates `cloudflared` on its own, and local apps do not need Portal, so deleting the registration over a refused key, or over a body Portal refused, would turn a Portal incident into an outage. A later transient failure doesn't replace `portal_rejected` with `cloud_validation_failed`.

A banner on every dashboard page reports both states. `cloud_validation_failed` reads "Can't check in with the Portal" rather than saying Portal is down, because a body Portal refused counts toward it and so does a rejected key during the wait above. `portal_rejected` reads "The Portal is refusing this Hub". Someone who may manage the Hub also sees `cihub register --code`. A member reads that an owner or admin has to pair it again.

The banner is behind the sign-in. `portal_rejected` mostly stops people at the sign-in itself. Membership is checked through Portal's device WhoIs, which refuses the same key, so a sign-in by anyone not yet linked on this Hub is refused. While the Hub reads `portal_rejected`, every WhoIs failure answers `503 AUTH_ERROR_PORTAL_REJECTED_HUB` (`portal_error=portal_rejected` on the CI Account button's redirect), which names the pairing and `cihub register --code`. On a Hub in any other state a WhoIs failure answers `503 AUTH_ERROR_ORG_CHECK_UNAVAILABLE`, "try again in a moment". The sign-in reads the phase the Hub holds in memory, the one `GET /api/registration/phase` reports. It doesn't read a registration row, because `setPhase` writes `portal_rejected` to the first row while WhoIs names the configured organization's, which can be the other one on a Hub holding two registrations. A restart keeps the phase. The Hub reads `starting` for the few seconds until boot reads its registration back, then `portal_rejected` again. Refused check-ins after the restart don't clear it.

`/login` reads the same phase from the unauthenticated `GET /api/registration/phase` and shows the note and the command above the form. It asks every 30 seconds, since anyone who reaches the page can open it. It doesn't read `GET /api/registration/status`, which sends Portal a check-in once its 30-second throttle has passed. A pairing sets the phase as it finishes, without a check-in, so the note goes at the next poll after `cihub register --code`. Someone already linked on this Hub still signs in, as during any WhoIs failure. Tests: the `portal_rejected` block under `admitHubPerson` in `packages/backend/src/modules/auth/__tests__/auth.service.test.ts`, the `portal_rejected` restart test in `packages/backend/src/modules/registration/__tests__/registration.service.test.ts` and `packages/frontend/src/modules/auth/components/portal-rejected-sign-in-notice.test.tsx`.

The desktop app signs in by itself and hands the result to `POST /api/auth/portal/desktop-session`. The browser has already said the sign-in worked by then, so a refusal has to say who refused. The app shows the Hub's sentence for the refusals above. For a refusal by Portal's token endpoint it shows the status and OAuth code, and for any other refusal by the Hub it shows the status. The Hub logs every refusal of a sign-in that carried a token as `Portal desktop session refused: <reason>`. When WhoIs couldn't confirm the membership, a second line says what Portal answered, for example `WhoIs answered HTTP 401`. Neither line holds a token or an email address.

### Pairing a registered Hub again

A Hub in `portal_rejected` or `tunnel_token_missing` accepts a new pairing without a reset. So does a Hub whose key Portal is rejecting but whose rejection isn't confirmed yet. Updating a Hub restarts it, which restarts the 10-minute wait, so the remedy below would otherwise be refused right after the update.

Pairing needs proof that the caller has the Hub's machine. This applies to `POST /api/registration/pair`, `register`, `prepare-fresh` and `mark-restore-intent`. Portal hands out pairing codes for the caller's own organization, so without this check anyone who can reach the Hub could pair it into theirs. Any one of these counts as proof:

- The host-local key from `state/settings.json`. `cihub`, the desktop app and CI-OS's headless setup service send it.
- The CLI token.
- The **setup code**, sent in the `X-CI-Hub-Setup-Code` header. This is how a browser on another computer pairs.
- For a Hub that already holds a registration, someone who may manage it: the operator who claimed it, or an organization owner or admin. A member's session isn't enough. When Portal can't confirm a person's role, the role the Hub stored at sign-in decides.

Where a request comes from proves nothing. An installed app that dials its own network's gateway on the Hub's published port arrives from the same address as the host, with a loopback `Host`, so "sent from the Hub's own machine" no longer counts.

An unpaired Hub writes the setup code to `state/setup-code`, which only the machine's user can read. The code is 8 characters, such as `ABCD-EFGH`. The Hub keeps the same code across restarts, deletes it once pairing succeeds, and writes a new one when the registration is reset.

- `cihub setup-code` prints the code and a link (`/device-registration?setup=…`) that fills it in.
- The desktop app reads the code itself, but only for this machine's own Hub page.
- Otherwise the setup page asks for the code.

After 10 wrong codes from anywhere, the Hub refuses every code for 15 minutes. A paired Hub has no setup code, so it refuses a caller without proof with `HUB_MANAGER_REQUIRED` and asks them to sign in as an owner or admin, or to run `cihub register` on the Hub's machine. It doesn't ask for a setup code. `GET /api/registration/device-id` gives a caller without proof no callback nonce and no Portal link. It answers `setup_code_required: true` instead, because the nonce is what lets a callback hand the Hub its identity.

The registration callback accepts a pairing for `portal_rejected` and `tunnel_token_missing` only. It carries its own one-time nonce instead of a session. On a Hub that holds a registration, it asks the same of its caller as `POST /api/registration/pair`. The deprecated `GET` callback carries no nonce, so it always needs the host-local key. CI-OS's headless setup service passes both checks because it reads the host-local key from the Hub's `state/settings.json` and sends it.

Earlier builds read these answers differently. They deleted the local registration and tunnel token on any `400`, including a schema refusal, and treated a `401` as transient. A Hub on such a build whose key Portal rejects reports `cloud_validation_failed` after three check-ins and refuses to pair with `Device is already registered.`

## Claimed Hubs degraded with Portal 401

On 2026-09-17, fleet preflight found five claimed Hubs `degraded` with `cloud_validation_failed`, and Portal's entitlement check answered `401` on the same five: core-4, core-14, beta-1, beta-3-glass, and liam-demo. The cause is on the Portal side. Nothing on the Hubs changed when their keys stopped working.

### Evidence

Read-only inspection of Hub, `cloudflared`, and settings files on each node showed the following:

- **The four Bill Co Hubs lost their keys at the same moment.** core-14, beta-1, beta-3-glass, and liam-demo (`hub-core-5-bill-co`) all had accepted check-ins at 05:30 UTC on 2026-09-16 and got `401` at 05:45 UTC.
- **Their tunnels failed in the same window.** Cloudflare's edge dropped the `cloudflared` connections on beta-1 at 05:41:31 UTC, liam-demo at 05:41:47, core-14 at 05:41:49, and beta-3-glass at 05:42:04. Those tunnels have failed to serve since. Keys and tunnels that end together, one device after another, match a removal in Portal, which deletes a device's key and its Cloudflare tunnel.
- **The Hubs kept sending the same credentials.** Each Hub's `settings.json`, which holds the device key, was last written on 2026-09-10 or 2026-09-11. All five Hubs, and the Hubs that pass, use `CI_CLOUD_URL=https://hub.ci.computer`, so none of them switched Portals.
- **Pairing again fixes it.** beta-max, also in Bill Co, lost its key in the same window and paired again at 23:55 UTC on 2026-09-16. Its check-ins pass.
- **core-4 (Hanz Corp) broke earlier.** Its `cloudflared` has logged `Unauthorized: Tunnel not found` since at least 2026-09-08, and its check-in failure counter reached 130 by 2026-09-15. Its device key still matches a backup of `settings.json` from 2026-08-10.
- **Apps did not start.** On core-4, the boot-time start of ci-memory, ci-hermes, ci-openclaw, and ci-import-tools failed on 2026-09-15 with `APP_INSTALL_PORTAL_DOWNLOAD_UNAUTHORIZED`, because the start entitlement check treated the `401` as a refusal. This build starts an installed app when the key is rejected; see [Entitlement checks on start and restart](#entitlement-checks-on-start-and-restart).

### Confirm in Portal

Portal operators can confirm what happened to each device. Each Hub's device ID is in `state/CI_HUB_STATUS.md` on that node.

1. Look up each device ID in the `device` table. Check whether the row exists and whether its `status` is `inactive`.
1. Search Portal Worker logs between 05:40 and 05:45 UTC on 2026-09-16 for `[remove] Device <device ID> removed`, which `DELETE /api/devices/:deviceId` logs on success. That route needs an owner or admin session. For core-4, search before 2026-09-08.
1. Check `audit_log` for `device.re_registered` rows whose `target_id` is one of those device IDs. Removal writes no audit row, so an empty result doesn't rule out a removal.

### Remedy

For each affected Hub:

1. In Portal, as an owner or admin of the Hub's organization, get a pairing code. If the device no longer appears, add it again. If it appears as inactive, re-register it.
1. Update the Hub to a build that includes this change. Otherwise the Hub refuses to pair while it is registered.
1. On the Hub, run `cihub register --code <code>`. It sends the host-local key from `state/settings.json`, so the Hub lets it pair an already registered Hub again.
1. Run `cihub doctor`. `Registration` shows a ready phase and `Portal check-in` shows `accepted`.

Pairing sends the Hub's current device key as proof of possession. Portal accepts a pairing without that proof only when the device row is `inactive` or absent. If Portal answers `DEVICE_PROOF_REQUIRED`, the row is live under a different key, so re-register the device in Portal and use the new code.

If the device was removed, its tunnel was deleted too. Pairing provisions a new tunnel and hands the Hub its token.

The web UI does not offer pairing for `portal_rejected` yet. Its pairing form and tunnel banner still handle only `tunnel_token_missing`, so use `cihub register`.

## Entitlement checks on start and restart

`MarketplaceEntitlementService` gates marketplace app lifecycle operations on Portal's `GET /api/entitlements/check`. It is a UX cache, not a commerce control. See [Hub ↔ Portal trust](security/hub-portal-trust.md#hub-cache-722--1212).

A restart that a person or an MCP key asks for uses the same policy as Start. Restart runs `docker compose down` and then `up --force-recreate`, so an ungated restart brought back an app that Start refused. `AppLifecycleService.restartApp` checks the policy before the app's status changes to `restarting`. A refused restart returns the error to the caller and leaves the app and its status as they were. If the check ran in the queued command instead, the failure would mark the app `stopped` while its containers kept running.

The Hub's own restarts skip the check. Each of them updates an app that is already running: a credential rotation, a saved config, an inference or custom-domain change, or a Memory key rotation. If Portal refused one of these, the app would keep running with credentials the Hub had already revoked. **Restart all** restarts only running apps, so it can't bring back an app that Start refused.

| Portal answer | Install and update | Start, and a restart a person or key asks for |
| --- | --- | --- |
| Entitled, free, or unknown app | Allowed | Allowed |
| `402` | Refused | Refused |
| `401`: device key rejected | Refused, because the bundle download and registry token that follow need the same key | Allowed, unless a check in the last 24 hours returned `402` |
| `409 ORGANIZATION_REQUIRED` or `403 DEVICE_NOT_IN_ORGANIZATION`: Portal can't place this Hub | Refused with a message saying how to repair it, even with an entitled answer cached | Allowed, unless a check in the last 24 hours returned `402` |
| Portal unreachable or `5xx` | Allowed only with an entitled answer cached in the last 24 hours | Allowed, unless a check in the last 24 hours returned `402` |

## The push key

Portal pushes to a Hub — an app install brokered through the store — used to authenticate with the
Hub's own Portal device key. That key is also what first-party Companion Memory holds to call
Portal as the device, so accepting it as a Hub operator credential made a compromised Memory
container a Hub operator. The check-in now carries a key the Hub mints for Portal instead
(`PortalPushKeyService`, an ordinary hashed and revocable row in Settings → Security named
"Companion Portal (push)"):

| Field | Direction | Meaning |
| --- | --- | --- |
| `hub_push_key_prefix` | Hub → Portal | Fingerprint of the key this Hub expects Portal to hold. Sent on every check-in. |
| `hub_push_key` | Hub → Portal | The key itself. Sent only until Portal has confirmed holding it. |
| `hub_push_key_prefix` | Portal → Hub | In the `2xx` body: the fingerprint of the key Portal holds for this device, `null` for none, absent from a Portal that predates the exchange. |

Once Portal answers with the Hub's own fingerprint, the Hub records the delivery
(`portalPushKeyDeliveredAt` in `state/settings.json`) and **stops accepting the device key as a
bearer**. Until then it keeps accepting it, so a Hub talking to an older Portal keeps working
exactly as before; the change lands on each Hub the first time its Portal confirms. A revoked row
or a Portal that has lost the key leads to a fresh key on the next check-in, and a registration
reset forgets it entirely.

The Hub also accepts the device key only while it holds a registration: its `device_registration`
row, or a pairing it is still setting up. Every registration reset deletes the row, including the
one that follows Portal's `DEVICE_NOT_ACTIVE` answer. From then on the Hub refuses the device key,
after a restart too, until it pairs again. It keeps the key to call Portal as the device, which
includes sending it as proof at that pairing.

The host side changed with it: `cihub` on the box (`claim`, `doctor`, `pool`) now presents the
`hubLocalKey` the Hub mints into `state/settings.json` at boot, not the device key.
