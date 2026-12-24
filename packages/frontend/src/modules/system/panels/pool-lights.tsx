import { type LinkFlow, mayMove } from '@/modules/system/pool-flow';
import { type PlacedPeer, REACH_HUB_R, REACH_MARKER_R, type ReachRoutingOff, visibleSpoke } from '@/modules/system/pool-reach';
import { type CSSProperties, useState } from 'react';

/*
 * THE LIGHTS IN THE POOL DRAWING — one per confirmed reading.
 *
 * When a fresh reading of the routing log says a reply is under way on a link, one light crosses that
 * link, once, toward whoever asked for it. Then it is gone until the next reading says so again.
 * Nothing loops: a light that keeps going says a request is still running long after anyone looked.
 * What stays on the drawing between readings is the thicker spoke and the word under the name, which
 * is also all that a reader who asked for less motion gets, and all that fits on a phone.
 *
 * A light is drawn as dashes that slide along the spoke, so it leaves the marker's edge and ends at the
 * Hub's circle without ever covering a label.
 */

/** A light's layers, back to front: a tail that thins out behind it, then a glow and a bright head. They share one leading edge. */
const LAYERS = [
  { length: 44, width: 2.5, className: 'stroke-primary/40' },
  { length: 26, width: 4, className: 'stroke-primary/40' },
  { length: 12, width: 8, className: 'stroke-primary/25' },
  { length: 9, width: 3, className: 'stroke-foreground' },
];
const LONGEST = Math.max(...LAYERS.map((layer) => layer.length));

/** Lights that start together read as a flash. A short step between them reads as separate requests. */
const STEP_MS = 120;
const MAX_STEPS = 6;

/** Below this many visible pixels a light is a blink, not a movement. Phones fall under it. */
const MIN_SPOKE = 48;

/**
 * A light starts only on a reading this new. The longest takes 1.8 s. A page come back to shows the
 * last reading it had until the next one arrives, and that must not play again.
 */
const FRESH_MS = 2_500;

interface Light {
  id: string;
  from: { x: number; y: number };
  to: { x: number; y: number };
  length: number;
}

function lightsOn(peer: PlacedPeer, flow: LinkFlow, hub: { x: number; y: number }, routingOff: ReachRoutingOff): Light[] {
  const { peerEnd, hubEnd, length } = visibleSpoke(peer, hub);
  const lights: Light[] = [];
  if (flow.sent === 'replying' && mayMove(peer, 'sent', routingOff)) lights.push({ id: `${peer.key}:sent`, from: peerEnd, to: hubEnd, length });
  if (flow.serving && mayMove(peer, 'serving', routingOff)) lights.push({ id: `${peer.key}:serving`, from: hubEnd, to: peerEnd, length });

  return lights;
}

/**
 * One light on its way. Whether it has one, and when it sets off, is settled the first time it is
 * drawn. A later render would find its reading too old and take it off halfway, or set it back
 * because another link has turned busy.
 */
function PoolLight({ light, order, readAt }: { light: Light; order: number; readAt: number }) {
  const [delay] = useState(() => (Date.now() - readAt < FRESH_MS ? Math.min(order, MAX_STEPS) * STEP_MS : null));
  if (delay === null) return null;

  return (
    <g data-light={light.id}>
      {LAYERS.map((layer) => (
        <line
          key={layer.width}
          x1={light.from.x}
          y1={light.from.y}
          x2={light.to.x}
          y2={light.to.y}
          className={`motion-safe:animate-pool-light ${layer.className}`}
          strokeWidth={layer.width}
          strokeLinecap="round"
          strokeDasharray={`${layer.length} ${light.length + LONGEST * 2}`}
          style={
            {
              // Its own width past each end: a dash that only touches the end of a line still draws its round cap.
              '--pool-light-from': `${layer.length + layer.width}px`,
              '--pool-light-to': `${layer.length - light.length - LONGEST - layer.width}px`,
              animationDelay: `${delay}ms`,
            } as CSSProperties
          }
        />
      ))}
    </g>
  );
}

export function PoolLights({
  peers,
  hub,
  flows,
  routingOff,
  readAt,
}: {
  peers: PlacedPeer[];
  hub: { x: number; y: number };
  flows: ReadonlyMap<string, LinkFlow>;
  routingOff: ReachRoutingOff;
  /** When the reading behind `flows` was taken. */
  readAt: number;
}) {
  // Every peer stands as far out as the next, so this is one answer for the whole drawing: judged by
  // each spoke's own length, a phone lit the slanted ones and left the flat ones dark.
  const [first] = peers;
  if (!first || Math.abs(first.x - hub.x) - REACH_HUB_R - REACH_MARKER_R < MIN_SPOKE) return null;

  const lights = peers.flatMap((peer) => {
    const flow = flows.get(peer.key);

    return flow ? lightsOn(peer, flow, hub, routingOff) : [];
  });
  if (lights.length === 0) return null;

  return (
    // A new reading is a new element, so every reading plays once and a re-render between two plays nothing.
    <g key={readAt} data-testid="pool-lights" fill="none" className="motion-reduce:hidden">
      {lights.map((light, index) => (
        <PoolLight key={light.id} light={light} order={index} readAt={readAt} />
      ))}
    </g>
  );
}
