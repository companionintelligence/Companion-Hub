/**
 * App Intents bridge (iOS Siri / Shortcuts / Spotlight / Action Button).
 *
 * The native Swift `AppIntent`s (see
 * `packages/mobile/src-tauri/gen/apple/Sources/AppIntents/`) don't navigate the
 * app themselves — they open a `cihub://intent/<action>` deep link. The Rust
 * shell captures it and emits a `deep-link-intent` event (or stashes it for
 * `consume_pending_intent` on a cold start). This module turns that action
 * string into a concrete navigation, reusing the existing mobile-connection
 * plumbing.
 *
 * The "open a specific Hub by name" intent passes a free-form name; we resolve
 * it here against the user's known Hubs (persisted when the picker loads them),
 * so all of the matching logic is testable JS rather than native code.
 *
 * Everything is inert off mobile (`isTauriMobileSync()` stays false).
 */
import { clearHubConnection, getHubBaseUrlSync, isTauriMobileSync, setHubConnection } from '@/lib/mobile-connection';
import { isAppUrnLike } from '@/lib/return-to-hub-app';
import { probeHub } from '@/modules/mobile-connect/portal-client';

const STORE_FILE = 'app-intents.json';
const KNOWN_HUBS_KEY = 'knownHubs';

export type IntentAction =
  | { kind: 'home' }
  | { kind: 'connect' }
  | { kind: 'switch' }
  | { kind: 'settings' }
  | { kind: 'open'; hub: string }
  // An installed app's page: the "Back to the Hub app" link a browser flow ends on (return-to-hub-app.ts).
  | { kind: 'app'; urn: string };

export interface KnownHub {
  id: string;
  name: string;
  hubUrl: string | null;
}

/** Where an intent should take the app. `reload` forces a full document load
 * (used when the active Hub base URL changes, so the API client re-initialises). */
export interface IntentNavigation {
  /** Null leaves the person on the screen they are on. */
  path: string | null;
  reload: boolean;
  /** The Hub an `open` intent named, when it did not answer: nothing was saved, and the person is to be told. */
  unanswered?: string;
}

/**
 * Parse a captured action string (the part after `cihub://intent/`) into a
 * typed action. Examples: `home`, `connect`, `open?hub=Apple%20Hub`.
 * Returns null for anything unrecognised.
 */
export function parseIntentAction(raw: string | null | undefined): IntentAction | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const qIdx = trimmed.indexOf('?');
  const path = (qIdx === -1 ? trimmed : trimmed.slice(0, qIdx)).toLowerCase();
  const query = qIdx === -1 ? '' : trimmed.slice(qIdx + 1);

  switch (path) {
    case 'home':
    case 'open-hub':
      return { kind: 'home' };
    case 'connect':
      return { kind: 'connect' };
    case 'switch':
      return { kind: 'switch' };
    case 'settings':
      return { kind: 'settings' };
    case 'open': {
      const hub = (new URLSearchParams(query).get('hub') ?? '').trim();
      return { kind: 'open', hub };
    }
    case 'app': {
      // Only an app id goes on to become a route; anything else a link carries is dropped.
      const urn = (new URLSearchParams(query).get('urn') ?? '').trim();
      return isAppUrnLike(urn) ? { kind: 'app', urn } : { kind: 'home' };
    }
    default:
      return null;
  }
}

/** Case-insensitive match of a spoken/typed Hub name against the known Hubs:
 * exact match first, then a unique substring match. */
export function matchHubByName(hubs: KnownHub[], name: string): KnownHub | null {
  const q = name.trim().toLowerCase();
  if (!q) return null;
  const exact = hubs.find((h) => h.name.trim().toLowerCase() === q);
  if (exact) return exact;
  const partial = hubs.filter((h) => h.name.trim().toLowerCase().includes(q));
  return partial.length === 1 ? (partial[0] ?? null) : null;
}

async function openStore() {
  const { load } = await import('@tauri-apps/plugin-store');
  return load(STORE_FILE);
}

/** Persist the user's Hubs so a later "open <name>" intent can resolve the name
 * even on a cold start. Mobile-only; best-effort. */
export async function publishHubsToIntents(hubs: KnownHub[]): Promise<void> {
  if (!isTauriMobileSync()) return;
  try {
    const store = await openStore();
    await store.set(
      KNOWN_HUBS_KEY,
      hubs.map((h) => ({ id: h.id, name: h.name, hubUrl: h.hubUrl })),
    );
    await store.save();
  } catch {
    // Best-effort — name resolution simply falls back to the connect screen.
  }
}

/** Read the persisted Hubs for intent name resolution. */
export async function loadKnownHubs(): Promise<KnownHub[]> {
  try {
    const store = await openStore();
    const hubs = await store.get<KnownHub[]>(KNOWN_HUBS_KEY);
    return Array.isArray(hubs) ? hubs : [];
  } catch {
    return [];
  }
}

/**
 * Resolve a typed action to a navigation target, performing any connection
 * side-effect (re-pointing at a different Hub) along the way.
 */
export async function resolveIntentNavigation(action: IntentAction, knownHubs: KnownHub[]): Promise<IntentNavigation> {
  switch (action.kind) {
    case 'home':
      return { path: '/', reload: false };
    case 'connect':
    case 'switch':
      // Re-pick a Hub. Clear the active connection first, otherwise the
      // `/connect` loader sees a chosen Hub and immediately redirects back to
      // `/`, making the intent a no-op. Reload so the API client re-inits.
      await clearHubConnection();
      return { path: '/connect', reload: true };
    case 'settings':
      return { path: '/settings', reload: false };
    case 'open': {
      const match = matchHubByName(knownHubs, action.hub);
      if (match?.hubUrl) {
        const inUse = getHubBaseUrlSync();
        if (inUse === match.hubUrl) {
          return { path: '/', reload: false };
        }
        // As in the picker, an address is saved only once its Hub answers: a saved one that never answered sends
        // every later start of the app to that Hub's sign-in. The Hub in use stays; with none, the picker is next.
        if (!(await probeHub(match.hubUrl))) {
          return { path: inUse ? null : '/connect', reload: false, unanswered: match.name };
        }
        // Different Hub → re-point the client and hard-reload so it re-inits.
        await setHubConnection(match.hubUrl);
        return { path: '/', reload: true };
      }
      // Unknown Hub, or one listed with no address → clear the active connection so
      // the picker can render instead of the `/connect` loader redirecting back home.
      await clearHubConnection();
      return { path: '/connect', reload: true };
    }
    case 'app': {
      // `<name>:<store>` is `/apps/<store>/<name>`; parseIntentAction already checked the shape.
      const separator = action.urn.indexOf(':');
      const name = action.urn.slice(0, separator);
      const store = action.urn.slice(separator + 1);
      return { path: `/apps/${encodeURIComponent(store)}/${encodeURIComponent(name)}`, reload: false };
    }
  }
}

/** Drain an intent captured by the Rust shell before the UI mounted (cold start
 * via Siri/Shortcuts). Returns the parsed action, or null. */
export async function takePendingIntent(): Promise<IntentAction | null> {
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    return null;
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const action = await invoke<string | null>('consume_pending_intent');
    return parseIntentAction(action);
  } catch {
    return null;
  }
}
