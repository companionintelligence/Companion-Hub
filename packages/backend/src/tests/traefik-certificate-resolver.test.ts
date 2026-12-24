import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import YAML from 'yaml';

// The shared test setup mocks `fs`; these assertions are ABOUT the real file on disk.
const { readFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');

/**
 * A certificate resolver named on the `websecure` entry point applies to every router there that sets
 * no TLS of its own, so Traefik asked Let's Encrypt for `.localhost` names, and with no ACME_EMAIL
 * each account registration failed. Only routers that name the resolver ask now.
 */
const config = YAML.parse(readFileSync(path.join(__dirname, '../../../..', 'packages/backend/assets/traefik/traefik.yml'), 'utf-8')) as {
  entryPoints: { websecure: { http: { tls?: unknown } } };
  certificatesResolvers: Record<string, unknown>;
};

describe('traefik.yml certificates', () => {
  it('keeps TLS on for websecure without naming a certificate resolver there', () => {
    // An empty map, not an absent or null key: without it 443 would answer plain HTTP.
    expect(config.entryPoints.websecure.http.tls).toEqual({});
  });

  it('still defines the resolver that app routers name', () => {
    expect(Object.keys(config.certificatesResolvers)).toEqual(['myresolver']);
  });
});
