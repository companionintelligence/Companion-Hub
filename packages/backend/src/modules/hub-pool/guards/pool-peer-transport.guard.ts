import { type CanActivate, type ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import type { Request } from 'express';
import { carriesTunnelMarker, POOL_PEER_TRANSPORT_REFUSAL } from '@/common/helpers/hub-pool';

/**
 * Refuses a peer-facing pool request that arrived through the Cloudflare tunnel.
 *
 * It guards `POST pair/request`, the one peer-facing write without `PoolPeerGuard` (which makes the
 * same check itself); `GET identify` stays open by design. Peers arrive over the tailnet or the LAN
 * API port and never carry a Cloudflare edge header ({@link carriesTunnelMarker}), while the tunnel
 * publishes the whole Hub API. With this guard, the public hostname can no longer reach the pairing
 * PIN or the pending-request slots.
 *
 * No constructor dependencies, so `HubPoolModule` needs no provider entry for it.
 */
@Injectable()
export class PoolPeerTransportGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<Request>();
    if (carriesTunnelMarker((name) => request.header(name))) {
      throw new ForbiddenException(POOL_PEER_TRANSPORT_REFUSAL);
    }
    return true;
  }
}
