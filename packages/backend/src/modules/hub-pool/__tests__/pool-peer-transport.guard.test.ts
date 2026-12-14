import { type ExecutionContext, ForbiddenException } from '@nestjs/common';
import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { POOL_PEER_TRANSPORT_REFUSAL, TUNNEL_MARKER_HEADERS } from '@/common/helpers/hub-pool';
import { PoolPeerTransportGuard } from '../guards/pool-peer-transport.guard';

/** Only the lookup the guard reads, with names lower-cased the way Express delivers them to `request.header()`. */
function createContext(headers: Record<string, string>): ExecutionContext {
  const req = { header: (name: string) => headers[name.toLowerCase()] } as unknown as Request;
  return { switchToHttp: () => ({ getRequest: () => req }) } as ExecutionContext;
}

describe('PoolPeerTransportGuard', () => {
  const guard = new PoolPeerTransportGuard();

  // `pair/request` takes no credential, so the transport is the only thing that keeps the public
  // hostname away from the pairing PIN and the pending-request slots.
  it.each(TUNNEL_MARKER_HEADERS.map((header) => [header]))('refuses a request carrying %s', (header) => {
    const context = createContext({ [header]: 'edge-value' });

    expect(() => guard.canActivate(context)).toThrow(ForbiddenException);
    expect(() => guard.canActivate(context)).toThrow(POOL_PEER_TRANSPORT_REFUSAL);
  });

  it('passes a request that carries only x-forwarded-for, which a LAN or tailnet caller can send', () => {
    expect(guard.canActivate(createContext({ 'x-forwarded-for': '100.64.0.7' }))).toBe(true);
  });

  it('passes a request with no headers at all', () => {
    expect(guard.canActivate(createContext({}))).toBe(true);
  });
});
