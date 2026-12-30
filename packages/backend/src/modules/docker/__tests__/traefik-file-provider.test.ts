import { describe, expect, it } from 'vitest';
import { parseTraefikFile, toTraefikFile, unreadableMiddlewareOption } from '../traefik-file-provider';

describe('unreadableMiddlewareOption', () => {
  // Each checked against Traefik v3.6.12: it loads the folder with these.
  it.each([
    { headers: { customrequestheaders: { 'X-Forwarded-Proto': 'https' }, stsSeconds: '31536000', browserXssFilter: 'true' } },
    { compress: 'true' },
    { contentType: 'true' },
    { redirectregex: { regex: '^/$', replacement: '/web', permanent: 'true' } },
    { stripprefix: { prefixes: '/a,/b' } },
    { retry: { attempts: '2', initialInterval: '1h1.5s' } },
    { ipAllowList: { sourceRange: '10.0.0.0/8', ipStrategy: { depth: '1' } } },
    { inFlightReq: { amount: '+5', sourceCriterion: { ipStrategy: 'true' } } },
    { errors: { status: '500', service: 's', query: '/', statusRewrites: { '418': '404' } } },
  ])('reads %j', (middleware) => {
    expect(unreadableMiddlewareOption(middleware)).toBeUndefined();
  });

  // And it takes no route from the folder at all with any of these.
  it.each([
    [{ notAType: { x: 'y' } }, 'notAType'],
    [{ headers: { nope: 'x' } }, 'headers.nope'],
    [{ headers: { customRequestHeaders: 'x' } }, 'headers.customRequestHeaders'],
    [{ headers: { frameDeny: 'yes' } }, 'headers.frameDeny'],
    [{ headers: { frameDeny: '' } }, 'headers.frameDeny'],
    [{ rateLimit: { average: 'abc' } }, 'rateLimit.average'],
    [{ rateLimit: { average: '0x10' } }, 'rateLimit.average'],
    [{ rateLimit: { average: '99999999999999999999' } }, 'rateLimit.average'],
    [{ rateLimit: { period: 'zz' } }, 'rateLimit.period'],
    [{ retry: { initialInterval: '99999999h' } }, 'retry.initialInterval'],
    [{ buffering: 'true' }, 'buffering'],
    [{ addPrefix: { prefix: { a: 'b' } } }, 'addPrefix.prefix'],
    [{ inFlightReq: { sourceCriterion: { ipStrategy: { depth: 'x' } } } }, 'inFlightReq.sourceCriterion.ipStrategy.depth'],
  ])('names what cannot be read in %j', (middleware, option) => {
    expect(unreadableMiddlewareOption(middleware)).toBe(option);
  });
});

describe('toTraefikFile', () => {
  it('leaves an ordinary file as YAML writes it, and reads back what it wrote', () => {
    const config = { http: { routers: { a: { rule: 'Host(`a.example`) && HeaderRegexp(`x`, `{1,2}`)' } } } };
    expect(toTraefikFile(config)).not.toContain('{{');
    expect(parseTraefikFile(toTraefikFile(config))).toEqual(config);
  });
});
