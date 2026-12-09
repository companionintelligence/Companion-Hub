import { AxiosError } from 'axios';
import { describe, expect, it } from 'vitest';
import { PortalUnreachableError } from '@/core/portal/portal-unreachable.error';
import { ApiKeyStoreUnavailableError, isDatabaseCredentialError, isTransientDbError } from '../api-key.errors';

/** Mimics DrizzleQueryError: wraps the driver failure as `cause`. */
function wrapped(code?: string, message = 'boom'): Error {
  const inner = Object.assign(new Error(message), code ? { code } : {});
  return new Error('Failed query: SELECT ... FROM api_keys', { cause: inner });
}

describe('isDatabaseCredentialError', () => {
  it('recognises the rejected login by its SQLSTATE, wrapped or not', () => {
    expect(isDatabaseCredentialError(wrapped('28P01', 'password authentication failed for user "companion"'))).toBe(true);
    expect(isDatabaseCredentialError(Object.assign(new Error('x'), { code: '28000' }))).toBe(true);
  });

  it('recognises the rejected login by its message when the driver dropped the code', () => {
    expect(isDatabaseCredentialError(new Error('password authentication failed for user "companion"'))).toBe(true);
  });

  it('is not a transient failure, so it is not retried', () => {
    const credentials = wrapped('28P01', 'password authentication failed');
    expect(isTransientDbError(credentials)).toBe(false);
  });

  it('does not match a reachability failure or a query bug', () => {
    expect(isDatabaseCredentialError(wrapped('EAI_AGAIN', 'getaddrinfo EAI_AGAIN ci-hub-db'))).toBe(false);
    expect(isDatabaseCredentialError(wrapped(undefined, 'column "owner_app_urn" does not exist'))).toBe(false);
  });
});

describe('isTransientDbError', () => {
  it('classifies the exact #933 failure — EAI_AGAIN wrapped by Drizzle — as transient', () => {
    expect(isTransientDbError(wrapped('EAI_AGAIN', 'getaddrinfo EAI_AGAIN ci-hub-db'))).toBe(true);
  });

  it.each(['ENOTFOUND', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE'])('classifies %s as transient', (code) => {
    expect(isTransientDbError(wrapped(code))).toBe(true);
  });

  it('classifies Postgres connection-class SQLSTATEs (08xxx, 57P03) as transient', () => {
    expect(isTransientDbError(wrapped('08006'))).toBe(true);
    expect(isTransientDbError(wrapped('57P03', 'the database system is starting up'))).toBe(true);
  });

  it('classifies pool connect-timeout / terminated-connection messages as transient', () => {
    expect(isTransientDbError(new Error('timeout exceeded when trying to connect'))).toBe(true);
    expect(isTransientDbError(new Error('Connection terminated unexpectedly'))).toBe(true);
  });

  it('classifies transient errno text in message even when code is absent', () => {
    expect(isTransientDbError(new Error('getaddrinfo EAI_AGAIN ci-hub-db'))).toBe(true);
    expect(isTransientDbError(new Error('connect ECONNREFUSED 172.18.0.3:5432'))).toBe(true);
  });

  it('classifies wrapped query errors whose inner message carries errno text but no code', () => {
    const inner = new Error('lookup ci-hub-db failed: ENOTFOUND');
    const drizzleWrapped = new Error('Failed query: SELECT ... FROM api_keys', { cause: inner });
    expect(isTransientDbError(drizzleWrapped)).toBe(true);
  });

  it('does NOT classify a plain query failure as transient', () => {
    // 42P01 = undefined_table: a real bug that retrying can never fix.
    expect(isTransientDbError(wrapped('42P01', 'relation "api_keys" does not exist'))).toBe(false);
    expect(isTransientDbError(new Error('syntax error at or near'))).toBe(false);
    expect(isTransientDbError('not even an error')).toBe(false);
  });

  it('survives a cyclic cause chain without hanging', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    a.cause = b;
    expect(isTransientDbError(a)).toBe(false);
  });

  // Its message (`connect ECONNREFUSED …`) and its axios cause both carry the errno a dropped database connection does.
  it('does NOT classify a Portal request nothing answered, however it is wrapped', () => {
    const portal = new PortalUnreachableError(new AxiosError('connect ECONNREFUSED 192.0.2.10:443', 'ECONNREFUSED'));

    expect(portal.message).toContain('ECONNREFUSED');
    expect(isTransientDbError(portal)).toBe(false);
    expect(isTransientDbError(new Error('Store read failed', { cause: portal }))).toBe(false);
  });
});

describe('ApiKeyStoreUnavailableError', () => {
  it('carries the original failure as cause', () => {
    const inner = wrapped('EAI_AGAIN');
    const err = new ApiKeyStoreUnavailableError(inner);
    expect(err.cause).toBe(inner);
    expect(err.name).toBe('ApiKeyStoreUnavailableError');
  });
});
