# Companion Intelligence platform architecture

This document explains how **Companion Hub**, **Companion Portal**, and **Companion Memory** divide platform responsibilities. The app store and Cloudflare edge support the self-hosted app platform with marketplace and network services.

---

## Platform overview

```
┌─────────────────────────────────────────────────────────────────────────────────┐
│                                 Users                                           │
│   Browser · Tauri Desktop · Mobile                                              │
└──────┬──────────────────────────┬──────────────────────────┬────────────────────┘
       │                          │                          │
       ▼                          ▼                          ▼
┌──────────────────┐   ┌──────────────────────┐   ┌──────────────────────────────┐
│ Companion Portal │   │    Companion Hub     │   │   Cloudflare Edge            │
│                  │   │                      │   │                              │
│  Cloudflare      │   │  Self-hosted on      │   │  DNS · Tunnel Ingress        │
│  Workers + D1    │   │  user hardware       │   │  Zero Trust Access · TLS     │
│                  │   │                      │   │                              │
│  Identity        │   │  NestJS API          │   │  Routes public traffic       │
│  Organizations   │   │  React Dashboard     │   │  to Hub via cloudflared      │
│  Device Pairing  │   │  Docker Management   │   │                              │
│  Tunnel Mgmt     │   │  Traefik Proxy       │   │                              │
│  App Store API   │   │  App Lifecycle       │   │                              │
│  Docker Registry │   │  RabbitMQ Workers    │   │                              │
│  OAuth Proxy     │   │  Tailscale VPN       │   │                              │
└──────────────────┘   └──────────────────────┘   └──────────────────────────────┘
       │                          │                          ▲
       │                          │                          │
       │    ┌─────────────────────┘                          │
       │    │  cloudflared tunnel connection                  │
       │    └────────────────────────────────────────────────┘
       │
       ▼
┌──────────────────┐
│  CI App Store    │
│                  │
│  Git repository  │
│  of app defs     │
│  (config.json +  │
│   compose specs) │
└──────────────────┘
```

Tailscale is the current private VPN plane. Headscale is a legacy option in older deployments.

### Component roles

| Component | Runtime | Primary role |
|-----------|---------|-------------|
| **Companion Portal** | Cloudflare Workers (Hono), D1, R2 | Cloud control plane — entitlements, identity, organizations, device registration, tunnel provisioning, app marketplace, Docker registry, and OAuth proxy |
| **Companion Hub** | Docker on user hardware (NestJS, PostgreSQL, RabbitMQ) | Appliance runtime — installs and supervises marketplace apps, manages local Traefik routing, and connects to Portal for tunnels and marketplace services |
| **Companion Memory** (`ci-memory`) | Docker on user hardware | Personal memory brain — stores and processes personal memory on the appliance |
| **CI App Store** | Git repository | App catalog — contains app definitions (metadata, Docker Compose specs, form schemas) consumed by Hubs via git clone |
| **Cloudflare Edge** | Cloudflare infrastructure | Network plane — terminates TLS, routes public traffic through tunnels to Hubs, enforces Zero Trust access policies |

Hub supervises applications on the appliance. Portal provides cloud control-plane services. Memory stores and processes personal memory on the appliance. This repository contains Hub; Portal and Memory are separate products.

---

## Identity and organizations

The Portal is the **single source of truth for identity**. Users create accounts on the Portal and organize access through organizations.

### Authentication

The Portal uses **Better-Auth** with multiple authentication methods:

| Method | Details |
|--------|---------|
| Email/password | Standard signup with email verification |
| OAuth | Google, GitHub, Discord (extensible to any OIDC provider) |
| Passkeys | WebAuthn for passwordless login |
| TOTP 2FA | Time-based one-time passwords with backup codes |

Sessions are stored in D1 and tracked via HTTP-only cookies. The Portal also maintains a JWKS endpoint so it can act as an **OIDC identity provider** for Cloudflare Zero Trust, allowing users to access their tunnel-exposed apps with the same Portal credentials.

### Organizations

Organizations are the multi-tenancy boundary. Every device, tunnel, and marketplace publication belongs to an organization.

```
Organization
  ├── Members (owner / admin / member roles)
  ├── Invitations (email-based, 7-day expiry)
  ├── Devices (registered Hubs)
  │     ├── Tunnel (Cloudflare tunnel instance)
  │     └── Applications (exposed apps)
  ├── Published Apps (developer store listings)
  └── Audit Log (all changes tracked)
```

- **Owners** have full control including org deletion and member role changes
- **Admins** can manage devices and members
- **Members** have read-only access
- Organizations cannot be deleted while they still have registered devices
- All mutations are recorded in the audit log with actor, action, target, and timestamp

---

## Device registration and pairing

The pairing flow connects a physical Hub to an organization on the Portal and provisions all necessary infrastructure (tunnel, DNS, access policies).

```
┌──────────┐                ┌──────────────┐                ┌──────────────────┐
│ Companion│                │   Browser    │                │   Companion      │
│   Hub    │                │              │                │    Portal        │
└────┬─────┘                └──────┬───────┘                └────────┬─────────┘
     │                             │                                 │
     │  1. Display pairing URL     │                                 │
     │  ─────────────────────────► │                                 │
     │     (includes device_id)    │                                 │
     │                             │  2. User opens URL, logs in     │
     │                             │ ───────────────────────────────►│
     │                             │                                 │
     │                             │  3. Select org + device name    │
     │                             │ ───────────────────────────────►│
     │                             │                                 │
     │                             │                    4. Portal:   │
     │                             │                    ┌────────────┤
     │                             │                    │ Validate   │
     │                             │                    │ device in  │
     │                             │                    │ whitelist  │
     │                             │                    │            │
     │                             │                    │ Create/    │
     │                             │                    │ reuse CF   │
     │                             │                    │ tunnel     │
     │                             │                    │            │
     │                             │                    │ Create DNS │
     │                             │                    │ CNAME      │
     │                             │                    │            │
     │                             │                    │ Create CF  │
     │                             │                    │ Access app │
     │                             │                    │            │
     │                             │                    │ Generate   │
     │                             │                    │ API key    │
     │                             │                    │            │
     │                             │                    │ Invalidate │
     │                             │                    │ pairing    │
     │                             │                    │ code       │
     │                             │                    └────────────┤
     │                             │                                 │
     │  5. Callback with credentials                                 │
     │ ◄────────────────────────────────────────────────────────────│
     │     { api_key, tunnel_id, tunnel_token,                      │
     │       organization_id, subdomain }                            │
     │                                                               │
     │  6. Save credentials, start cloudflared                       │
     │  7. Hub now reachable at:                                     │
     │     hub-{device-slug}-{org-slug}.{domain}                    │
```

### What gets provisioned

| Resource | Created by | Details |
|----------|------------|---------|
| **Cloudflare Tunnel** | Portal → Cloudflare API | Named `hub-{device_id}`, one per device |
| **DNS CNAME** | Portal → Cloudflare API | `hub-{device-slug}-{org-slug}.{domain}` → `{tunnelId}.cfargotunnel.com` |
| **Access Application** | Portal → Cloudflare API | Zero Trust policy protecting the Hub's public URL |
| **Device Registration** | Portal D1 | Links device ID to organization, tracks `lastSeen` |
| **Application Row** | Portal D1 | `privilegedKind='hub'` entry representing the Hub itself (port 5002) |
| **OAuth Client** | Portal D1 | Registers the device for OAuth proxy flows |
| **API Key** | Portal D1 | Per-device UUID secret for Hub → Portal authentication |

The pairing code is a 6-character alphanumeric string, single-use — once consumed it's replaced with `used-{UUID}` so it can never be reused.

---

## Tunnel networking and app exposure

Once a Hub is paired, it can expose installed apps to the internet through the Cloudflare tunnel.

### App exposure flow

```
┌──────────┐           ┌──────────────┐           ┌──────────────┐
│ Companion│           │ Companion    │           │  Cloudflare  │
│   Hub    │           │   Portal     │           │              │
└────┬─────┘           └──────┬───────┘           └──────┬───────┘
     │                        │                          │
     │  POST /api/tunnels/    │                          │
     │  state                 │                          │
     │  { apps: [...] }       │                          │
     │ ──────────────────────►│                          │
     │                        │                          │
     │                        │  PUT tunnel config       │
     │                        │  (ingress rules)         │
     │                        │ ────────────────────────►│
     │                        │                          │
     │                        │  Create/update DNS       │
     │                        │  CNAMEs per app          │
     │                        │ ────────────────────────►│
     │                        │                          │
     │                        │  Create/update Access    │
     │                        │  Applications            │
     │                        │ ────────────────────────►│
     │                        │                          │
     │                        │  Delete stale app        │
     │                        │  DNS + Access records    │
     │                        │ ────────────────────────►│
     │                        │                          │
     │  200 OK                │                          │
     │ ◄──────────────────────│                          │
```

### How it works

1. **Hub syncs state** — Whenever an app's exposure changes (install, update-config, uninstall), the Hub's `CloudflareClientService` calls `POST /api/tunnels/state` with the full list of currently exposed apps.

2. **Portal rebuilds tunnel config** — The Portal processes the sync:
   - Generates one ingress rule per synced entry — the Hub itself first, then each user app as `{app-subdomain}-{device-slug}-{org-slug}.{domain}`
   - Points each app's rule at the origin the Hub named in the sync: `traefik:80`, the Hub's Traefik container. The Hub's own row (`privilegedKind: 'hub'`) is filtered out and its rule rebuilt from Portal's database as `host.docker.internal:{hubListenPort}` — the Hub's published API port, not Traefik (CI-Portal `SyncState.ts`)
   - Sets `originRequest.httpHostHeader` to the app's local hostname so Traefik on the Hub can route by hostname
   - Sends the complete ingress configuration to Cloudflare's tunnel API

3. **Portal manages DNS** — For each app, creates or updates a DNS CNAME pointing to the tunnel. Stale apps (no longer in the sync payload, not pinned, not privileged) have their DNS records and Access applications cleaned up.

4. **Cloudflare routes traffic** — The `cloudflared` daemon on the Hub maintains a persistent encrypted connection to Cloudflare's edge. Incoming HTTPS requests are matched against ingress rules and proxied to the local service.

### Ingress rule generation

```yaml
# Generated by Portal, applied to Cloudflare tunnel
ingress:
  - hostname: hub-mydevice-myorg.ci.computer
    service: http://host.docker.internal:5002

  - hostname: jellyfin-mydevice-myorg.ci.computer
    service: http://traefik:80
    originRequest:
      httpHostHeader: jellyfin-mydevice-myorg.ci.lan

  - hostname: nextcloud-mydevice-myorg.ci.computer
    service: http://traefik:80
    originRequest:
      httpHostHeader: nextcloud-mydevice-myorg.ci.lan

  - service: http_status:404    # catch-all fallback
```

Every app rule targets `traefik:80` — the Hub reports `hostname: 'traefik', localPort: 80` for
each entry in `ExposureSyncService`, and `cloudflared` resolves that name through Docker DNS. Since
the edge-network change, `cloudflared` sits on the `ci_hub_edge` network only, so the name
resolves to Traefik's fixed edge address and Traefik trusts the forwarded client address from
that hop (`forwardedHeaders.trustedIPs` in `assets/traefik/traefik.yml`). Trusting a hop keeps
every forwarded header it sends, and Cloudflare passes a visitor's own `X-Real-Ip`,
`X-Forwarded-Uri` and the like through, so each tunnel route strips those first
(`ci-hub-edge-headers@file`) and the Hub's forward auth decides from the request the router
matched (`trustForwardHeader: false`). Nothing can join the edge network at an address Docker
picks (its `ip_range` holds none), and the Hub refuses an app whose `networkMode` names a network,
so no app can hold a hop's address. The `httpHostHeader`
carries the app's local hostname, which is what Traefik's routers match on; the public hostname
the tunnel received is not what the router expects.

Every route behind the Hub sign-in names `ci-hub`, a chain of `ci-hub-no-store` and the forward
auth (`ci-hub-forward-auth`), under both the file and the Docker provider. `ci-hub-no-store` sets
`Cache-Control: private, no-store` on every answer that passes it (the sign-in's own redirects
included) and removes `CDN-Cache-Control` and `Cloudflare-CDN-Cache-Control`, which Cloudflare would
read in its place. Neither Cloudflare nor a browser keeps a copy of an answer meant for a signed-in
visitor. Routes without the sign-in keep the app's own headers. A manifest that names
`ci-hub@docker` on a router of its own gets `ci-hub@file` in its place (`withSignInUnderFileProvider`
in traefik-labels.builder.ts). The Hub writes dynamic.yml on every boot, while its container's labels
change only with the installed compose file.

The paths the operator exempts from the sign-in ("Exempt these paths from Hub login:", `publicPaths`)
reach Traefik as the `ci-hub.public-paths` label on each of the app's containers. apps.yml then holds a
`-public-paths` twin next to every app router on the `web` entry point whose chain has the sign-in, a
listing's routes on its other services included: the rule narrowed to those paths, the same service
and the chain without the sign-in (`publicPathsRouter` in traefik-config.service.ts). Each twin ranks
one above both ranks of its router, as the `-session` copies do, so the twins keep the routers' order
and an exempt path reaches the service it would reach anyway. The twins live in apps.yml because a
listing's rule has the length Traefik ranks it by only once compose fills in `${APP_LOCAL_DOMAIN}`.
A twin in the labels, ranked by its own rule, outranked the listing's routes and sent their paths to
the app's main service. The service-worker reset routers get none: the sign-in decides that fetch.
apps.yml doesn't copy routers on `websecure` alone or routers without a `service` or `entrypoints`
label, so they get no twin and an exempt path keeps the sign-in there. Nothing the Hub sets up sends
an app's requests to `websecure`: the tunnel (custom domains included) and Tailscale Services connect
to `web`. A listing's router on both entry points is copied with both, as is its twin. Each app's
paths are the ones all its running containers name, so while they disagree (one recreated before
another) a path one of them dropped keeps the sign-in. Port-expose routes have no exempt paths.
Tailscale Service hostnames get their twins in tailscale-services.yml.

Routes without the sign-in still serve apps with a login of their own, whose answers to a signed-in
visitor are just as private: apps whose operator switched the Hub login off and the twins of the
paths the operator exempted from it (`-public-paths`). Next to every app router on the `web` entry
point apps.yml holds a `-session` copy (`sessionRouter` in traefik-config.service.ts), twins and
routers with the login included. port-expose.yml holds one next to every port-expose route. Each copy
matches the same requests only when they carry a `Cookie` or `Authorization` header, ranks one above
the router and puts `ci-hub-session-no-edge-cache` first in the same chain, so it has the login
exactly when its router has it. That middleware sets
`Cloudflare-CDN-Cache-Control: no-store`, which only Cloudflare reads and which it does not pass on,
so browsers keep the app's own `Cache-Control`. Requests without either header go to the router
itself and a public site's files stay cached at the edge. The copies live only in the file provider
and outrank the Docker provider's routers, so the Hub container's labels don't change. The routes on
Tailscale Service hostnames (tailscale-services.yml) get none: they answer over the tailnet only.

Answers a route sent without the sign-in may already sit in Cloudflare's cache when the sign-in
comes back. A settings save that turns the Hub login back on for an app on Public web, or takes a
path off "Exempt these paths from Hub login:", asks Companion Portal to purge the app's public
hostname (`purgeEdgeCache` in exposure-sync.service.ts, `POST /devices/applications/purge-cache`).
It goes once the restart that applies the save settles, so the old container can't fill the cache
again, and right away for a stopped app. A restart or start that leaves the old container running
(refused before `down`, or never taken by the queue) purges and keeps the purge due for the next one.
So does a save while an update holds the app or a stop is under way. The Portal allows a device 3
purges a minute, so a refusal that can pass (429, 5xx, no answer) is asked again twice. The Hub names
the app by its subdomain; the Portal builds the hostname from its own rows for the device. An app
that leaves Public web needs no request: the Portal purges a name when it releases its record
(CI-Portal#1114, release-device-dns.test.ts). A port exposed on Public web gets the same purge when
its login goes back on, at once, since its route is in port-expose.yml. Tests:
app-lifecycle.service.test.ts ("purging Cloudflare's copies when the Hub login covers more"),
edge-cache-purge.test.ts, port-expose.service.test.ts.

Every app router ends with `ci-hub-app-starting@file`, an `errors` middleware for 502 and 504.
It leaves 503 alone: apps send that on purpose, with a body their own clients read. While an
app's container is up but the app does not answer yet, Traefik fetches
`GET /api/apps/starting` from the Hub with the visitor's `Host` and shows "*App* is starting…"
(or that it is stopped or not responding) as a 503 (`statusRewrites`). Cloudflare puts its own
"Bad gateway" page in place of an origin 502 or 504 but passes a 503 through, which is what lets a
Public Web visitor see the page. It runs after forward auth, so a visitor who is not signed in
still gets the login page, and it is on no route of the Hub's own. Apps opened on their own port
or over the Private VPN do not pass through Traefik and do not get the page.

The page also covers the seconds of a restart or an update when an app has no containers at all.
Traefik drops an app's Docker routers with its containers, so the `apps.yml` the Hub writes for the
file provider keeps a second copy of each app router, `<router>-down`: the same rule and middleware
chain, forward auth included, pointed at a service of the app's own on Traefik's loopback, where
every request fails with a 502 that the middleware turns into the page. Its priority is 1, 2 and so
on, in the order Traefik ranks the app's own routers, so it answers only while those are gone, which
also covers a container whose Docker health check has not passed yet.

The Hub rebuilds `apps.yml` from the containers running at that moment: on the Start, Stop, Restart
and Install of an app that goes out through Traefik, on every Uninstall, and when it starts itself.
A rebuild keeps the down routes of an app
with no container from the `apps.yml` it replaces, as long as the database says the app is running,
coming back (starting, restarting, updating, resetting, backing up, restoring) or stopped while it
still goes out through Traefik (`ADDRESS_KEPT_STATUSES`). So a stopped app's address answers
"*App* is stopped. Start it in Companion Hub, then reload this page." Uninstall marks the app
uninstalling before it takes it down and rebuilds `apps.yml` after, so a removed app's address
answers Traefik's `404 page not found`. A restart rebuilds it right after `compose down` as well, so
no route keeps an address the old containers had. Only a route an earlier `apps.yml` had is kept: an
app stopped by a Hub from before this behavior has none until it next runs.

The Cloudflare sync keeps a Public Web app in its payload in the same states, a first install
aside, so Companion Portal keeps its DNS record while it is stopped or being updated, backed up or
restored. That record still counts against the organization's public-subdomain allowance. To free
the slot, switch the app to This Machine Only or uninstall it.

The Hub's own rule is the exception: Portal always rebuilds it as
`host.docker.internal:{hubListenPort}`, whatever the Hub's entry says. `cloudflared` reaches that
through the host's published port (its `extra_hosts` entry is load-bearing), so the Hub sees those
requests from a Docker bridge gateway, not from Traefik, and does not resolve their forwarded
client address. Express's `req.ip` stays the gateway on that route. Only the sign-in rate limits
read the visitor from `CF-Connecting-IP` there, because `localhost:5002` and an app container
dialing the host arrive from the same gateway; a forged header can only spend a capped shared
budget (`AuthRateLimiter.admitRequest`, tested in `auth-rate-limiter.test.ts`). A password sign-in
the Hub passes on to Portal names the same visitor in `x-hub-visitor-ip`, next to the device key in
`x-device-key`, so Portal's own sign-in limit counts each visitor apart and not the whole Hub as one
caller (`AuthService.visitorHeaders`, tested in `auth.service.test.ts`). A header naming a private
or loopback address is not Cloudflare's, so that sign-in names the gateway instead
(`clientAddress`, tested in `auth-rate-limiter.test.ts`). An earlier shape targeted
`host.docker.internal:{port}` for every app too.

### Three exposure modes

| Mode | Routing | Auth | Use case |
|------|---------|------|----------|
| **Local only** | `http://127.0.0.1:{port}` (ADR 001); Traefik `*.{LOCAL_DOMAIN}` is tunnel origin only | Direct / host-only session | This computer |
| **Cloudflare Tunnel** | Sibling `{app}-{device}-{org}.{domain}` via Cloudflare edge | Hub forward-auth + **edge ticket SSO** (ADR 002) when Hub/app cookies cannot span siblings | Public internet access |
| **Tailscale VPN** | Tailscale IP through Tailscale coordination | End-to-end encrypted | Private remote access without public DNS |

---

## App store and marketplace

Apps flow through the platform via two channels: the **git-based app catalog** (free, open-source) and the **Portal marketplace API** (supports paid apps, reviews, and a Docker registry).

### Git-based app catalog (CI App Store)

The CI App Store is a **git repository** containing app definitions:

```
CI-App-Store/
  apps/
    nextcloud/
      config.json              # App metadata (name, port, categories, form fields)
      docker-compose.json      # Service definition (images, volumes, env)
      metadata/
        description.md         # Long-form description
        logo.jpg               # App icon
    jellyfin/
      ...
```

**How Hubs consume it:**

1. Hub stores have the store URL in the `app_store` database table (type: `git`)
2. On startup and periodically, `RepoEventsQueue` workers clone/pull the repository to `$DATA_DIR/repos/{slug}/`
3. `MarketplaceService` loads `config.json` from each app, builds a MiniSearch full-text index
4. Users browse the index in the Hub's app store UI
5. On install, app files are copied from the repo to the installed apps directory and Docker Compose is run

```
┌──────────┐         git clone/pull        ┌──────────────────┐
│Companion │ ────────────────────────────── │ CI App Store     │
│ Hub      │                                │                  │
│          │                                │ (GitHub repo)    │
│ repos/   │ ◄──────────────────────────── │ apps/{name}/     │
│          │        app definitions         │   config.json    │
└──────────┘                                │   compose.json   │
                                            └──────────────────┘
```

### Portal marketplace API

For published apps (including paid apps), the Portal provides a REST API and Docker registry:

```
┌──────────────┐    GET /api/store         ┌──────────────────┐
│ Companion Hub│ ─────────────────────────►│ Companion Portal │
│  (frontend)  │    browse apps            │  (Hono API)      │
│              │ ◄─────────────────────────│                  │
│              │    app metadata + compose  │  D1: store_app   │
│              │                            │  D1: versions    │
│              │    GET /api/store/:id/     │  R2: images,     │
│              │    install                 │      compose,    │
│              │ ─────────────────────────►│      metadata    │
│              │ ◄─────────────────────────│                  │
│              │    { compose, config }     │                  │
│              │                            │                  │
│  Docker      │    docker pull             │  Docker V2       │
│  Engine      │    portal.ci.computer/     │  Registry        │
│              │    app-slug:latest         │  /v2/*           │
│              │ ─────────────────────────►│                  │
│              │ ◄─────────────────────────│  R2: blobs,      │
│              │    image layers            │      manifests   │
└──────────────┘                            └──────────────────┘
```

**Publishing workflow:**

1. Developer packages their app as a tar.gz archive (config.json + docker-compose.json + metadata/)
2. Calls `POST /api/store/ingest` with the archive and an admin API key
3. Portal validates schemas, extracts files, uploads to R2, creates/updates D1 records
4. If the app includes Docker images, they're pushed to the Portal's OCI-compatible registry

**Store data model:**

| Table | Purpose |
|-------|---------|
| `store_app` | App listings — title, description, pricing, tags, privacy labels, status (draft/published/archived) |
| `store_app_version` | Versioned releases — semver, changelog, compose definition, published flag |
| `store_review` | User ratings (1–5) with optional developer responses |
| `store_discount` | Discount codes — percentage or fixed, per-app or global, usage limits, expiry |
| `store_subscription` | Active subscriptions per user (ties to payment provider) |
| `store_transaction` | Immutable purchase records (amount, currency, status, payment intent) |

**Pricing models:** Free, Paid (fixed), Pay-What-You-Want (min/suggested price), Subscription (monthly/yearly).

### Docker registry

The Portal implements the **OCI Distribution Spec** (Docker V2 Registry) backed by Cloudflare R2:

```
Docker Client                   Portal /v2/*                   R2 Storage
     │                               │                              │
     │  GET /v2/                     │                              │
     │  (version check)              │                              │
     │ ─────────────────────────────►│                              │
     │                               │                              │
     │  GET /v2/app/manifests/latest │                              │
     │ ─────────────────────────────►│── GET docker/app/manifests ─►│
     │ ◄─────────────────────────────│◄─────────────────────────────│
     │                               │                              │
     │  GET /v2/app/blobs/sha256:... │                              │
     │ ─────────────────────────────►│── presigned R2 URL ─────────►│
     │ ◄─────────────────────────────│◄─────────────────────────────│
     │  (redirect to R2)             │                              │
```

- Repositories are **private by default** — require Basic Auth or Bearer JWT
- Public repositories (marked with a `docker/{repo}/public` marker in R2) are readable without auth
- Large blobs are served via R2 presigned URLs to avoid proxying through the Worker
- Push operations (used during publishing) require admin credentials

---

## OAuth proxy

The Portal acts as an **OAuth proxy** so that Hub-installed apps can integrate with third-party services (GitHub, Google, etc.) without each Hub needing its own OAuth client credentials.

```
┌──────────┐         ┌──────────────┐         ┌──────────────┐
│ Companion│         │ Companion    │         │  OAuth       │
│   Hub    │         │   Portal     │         │  provider    │
│  (app)   │         │  (proxy)     │         │              │
└────┬─────┘         └──────┬───────┘         └──────┬───────┘
     │                      │                        │
     │  POST /oauth/        │                        │
     │  authorize           │                        │
     │  {provider, scopes}  │                        │
     │ ────────────────────►│                        │
     │                      │                        │
     │  {authorization_url} │                        │
     │ ◄────────────────────│                        │
     │                      │                        │
     │  redirect user ──────┼───────────────────────►│
     │                      │                        │
     │                      │  callback with code    │
     │                      │ ◄──────────────────────│
     │                      │                        │
     │                      │  exchange code + PKCE  │
     │                      │ ──────────────────────►│
     │                      │ ◄──────────────────────│
     │                      │  {access, refresh}     │
     │                      │                        │
     │                      │  encrypt refresh token │
     │                      │  store in D1           │
     │                      │                        │
     │  redirect with       │                        │
     │  opaque proxy token  │                        │
     │ ◄────────────────────│                        │
     │                      │                        │
     │  later: POST /oauth/ │                        │
     │  token/refresh       │                        │
     │ ────────────────────►│  rotate tokens         │
     │                      │ ──────────────────────►│
     │  new access token    │                        │
     │ ◄────────────────────│                        │
```

**Security properties:**
- Hub devices never see the Portal's OAuth client secret
- Refresh tokens are encrypted with AES-256-GCM before storage in D1
- Hubs only receive opaque proxy tokens — the real provider tokens stay in the Portal
- PKCE (Proof Key for Code Exchange) prevents authorization code interception
- Each device is registered as an OAuth client with allowed callback origins validated on every request

---

## Hub ↔ Portal communication

All communication between a Hub and the Portal is authenticated via the device's **API key** (a UUID generated during pairing).

### Authentication

The Hub sends its credentials in the `x-device-key` header. The Portal's `deviceAuthMiddleware` validates the key against the `device` table and injects the device context into the request.

### API calls made by Hub

| Hub action | Portal endpoint | Purpose |
|------------|----------------|---------|
| Registration check | `GET /api/devices/pair?pairing_code=...` | Check if device is ready for pairing |
| Complete pairing | `POST /api/devices/pair` | Finish registration, get credentials |
| Sync exposed apps | `POST /api/tunnels/state` | Update tunnel ingress rules and DNS |
| Browse marketplace | `GET /api/store` | List published apps with search/filter |
| Get app install bundle | `GET /api/store/:id/install` | Download compose + config for installation |
| Get app image | `GET /api/store/:id/image` | Stream app logo from R2 |
| Docker image pull | `GET /v2/{name}/manifests/...`, `GET /v2/{name}/blobs/...` | Pull Docker images from Portal registry |
| OAuth initiation | `POST /api/oauth/authorize` | Start third-party OAuth flow |
| Token refresh | `POST /api/oauth/token/refresh` | Rotate OAuth access tokens |
| Token revocation | `POST /api/oauth/token/revoke` | Revoke OAuth tokens |

### Data locations

| Data | Location | Why |
|------|----------|-----|
| User accounts, sessions | Portal (D1) | Central identity, SSO across devices |
| Organizations, members | Portal (D1) | Multi-tenant boundary |
| Device registry, API keys | Portal (D1) | DRM + device management |
| Tunnel config, DNS records | Portal → Cloudflare | Cloud-managed networking |
| App store listings, versions, reviews | Portal (D1 + R2) | Marketplace is cloud-hosted |
| Docker images | Portal (R2) | Centralized registry |
| Installed app state, config | Hub (PostgreSQL) | Local data sovereignty |
| App data volumes | Hub (Docker volumes) | User data stays on their hardware |
| Personal memory data | Companion Memory (`ci-memory`) on the appliance | Personal memory stays on the user's hardware |
| Traefik routes | Hub (filesystem) | Local reverse proxy config |
| App backups | Hub (filesystem) | Local backup archives |
| Hub user accounts | Hub (PostgreSQL) | Local auth (separate from Portal identity) |

---

## App installation end to end

The following sequence shows how an app moves from browsing to running:

```
1. USER BROWSES APP STORE
   Hub Frontend ──GET /api/marketplace/apps──► Hub Backend
                                                │
                                   MiniSearch index (cached)
                                   built from git repo + Portal API
                                                │
   Hub Frontend ◄── app list with metadata ────┘

2. USER CLICKS INSTALL
   Hub Frontend ──POST /api/app-lifecycle/{urn}/install──► Hub Backend
                  { config form values }                     │
                                                             │
                                              Validate config (domain
                                              conflicts, port conflicts,
                                              architecture support)
                                                             │
                                              Acquire mutex for app URN
                                                             │
                                              Publish to AppEventsQueue
                                                             │
   Hub Frontend ◄── SSE: status=installing ─────────────────┘

3. WORKER PROCESSES INSTALL
   RabbitMQ Worker:
     a. Copy app files from repos/{store}/{app}/ → apps/{store}/{app}/
     b. Generate docker-compose.yml from app spec + user config
     c. Write app.env with form field values
     d. Allocate ports in database
     e. docker compose pull  (download images — from Portal registry or Docker Hub)
     f. docker compose up -d (start containers)
     g. Write Traefik dynamic config for local routing

4. HUB SYNCS EXPOSURE (if app is exposed)
   Hub Backend ──POST /api/tunnels/state──► Companion Portal
                 { apps: [{ name, subdomain,     │
                   localPort, protocol }] }       │
                                                  │
                            Portal rebuilds tunnel ingress
                            Portal creates/updates DNS CNAME
                            Portal creates Access Application
                                                  │
   Hub Backend ◄── 200 OK ──────────────────────┘

5. APP IS RUNNING
   Local:   https://nextcloud.ci.lan (via Traefik)
   Public:  https://nextcloud-mydevice-myorg.ci.computer (via Cloudflare tunnel)
   VPN:     https://100.64.x.x:port (via Tailscale)
```

---

## Security boundaries

```
┌─────────────────────────────────────────────────────────────┐
│ TRUST BOUNDARY: Internet                                     │
│                                                              │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Cloudflare Edge                                      │    │
│  │  TLS termination · DDoS protection · WAF             │    │
│  │  Zero Trust Access (OIDC via Portal)                 │    │
│  └──────────────────────┬──────────────────────────────┘    │
│                          │ encrypted tunnel                  │
│  ┌───────────────────────┼─────────────────────────────┐    │
│  │ TRUST BOUNDARY: User  │ Network                      │    │
│  │                       ▼                              │    │
│  │  ┌─────────────────────────────────────────────┐    │    │
│  │  │ Companion Hub (Docker)                       │    │    │
│  │  │  Traefik (forward-auth → Hub JWT check)      │    │    │
│  │  │  Hub API (Argon2 passwords, JWT sessions)    │    │    │
│  │  │  App containers (network-isolated)           │    │    │
│  │  │  PostgreSQL (local, not exposed)             │    │    │
│  │  │  RabbitMQ (local, not exposed)               │    │    │
│  │  └─────────────────────────────────────────────┘    │    │
│  └─────────────────────────────────────────────────────┘    │
│                                                              │
│  ┌─────────────────────────────────────────────────────┐    │
│  │ Companion Portal (Cloudflare Workers)                │    │
│  │  Better-Auth (sessions, passkeys, 2FA)               │    │
│  │  Organization-scoped data isolation                  │    │
│  │  Device API key authentication                       │    │
│  │  Encrypted OAuth token storage (AES-256-GCM)         │    │
│  │  Audit logging on all mutations                      │    │
│  │  DRM device whitelist                                │    │
│  └─────────────────────────────────────────────────────┘    │
└─────────────────────────────────────────────────────────────┘
```

### Authentication layers

| Boundary | Mechanism |
|----------|-----------|
| User → Portal (web) | Better-Auth: email/password, OAuth, passkeys, TOTP 2FA |
| User → Hub (web) | Hub-local JWT sessions with Argon2 passwords, optional TOTP |
| User → Exposed app (Cloudflare) | Cloudflare Zero Trust with Portal as OIDC IdP |
| User → Exposed app (LAN) | Traefik forward-auth to Hub's `/api/auth/traefik` |
| Hub → Portal (API) | Device API key in `x-device-key` header |
| Docker → Portal (registry) | Basic Auth or Bearer JWT |
| Portal → Cloudflare (API) | Cloudflare API token (per-environment secret) |

### Data sovereignty

Application and personal memory data remain on the appliance. Portal stores only:
- User identity and organization structure
- Device metadata and API keys
- Tunnel configuration
- App marketplace listings
- OAuth proxy tokens (encrypted)

App data, configuration files, Docker volumes, database contents, backups, and Companion Memory data remain on the user's hardware.

---

## Environment matrix

| Environment | Portal domain | Hub Compose | Portal D1 | Portal R2 | Registry |
|-------------|--------------|-------------|-----------|-----------|----------|
| Local dev | `localhost:8415` | `docker-compose.local.yml` | `ci-cloud-db-local` | `ci-registry-local` | local /v2 |
| Dev | `hub.companionintelligence.com` | `.env.dev` | `ci-cloud-db-dev` | `ci-registry-dev` | dev /v2 |
| Staging | `portal.companionintel.com` | `.env.staging` | `ci-cloud-db-staging` | `ci-registry-staging` | staging /v2 |
| Production | `portal.ci.computer` | `.env.prod` | `ci-cloud-db-prod` | `ci-registry-prod` | prod /v2 |

Hub environments (`local`, `dev`, `staging`, `prod`) each point to their corresponding Portal via the `CI_CLOUD_URL` environment variable (treat `CI_CLOUD_URL` as the **Portal URL** in code and docs; `portalUrl` in new APIs).

