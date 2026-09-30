// The Learning Lab's worlds by name: coding (src/lab/world.ts), support and ops (worlds/).

import { CODING, type World } from '../world.ts';
import { OPS } from './ops.ts';
import { studioWorld } from './studio.ts';
import { SUPPORT } from './support.ts';

export const WORLDS: Record<string, World> = {
  coding: CODING,
  support: SUPPORT,
  ops: OPS,
  // held out (benchmark v2): measured, never tuned on
  studio: studioWorld(0),
  'studio-noise10': studioWorld(0.1),
  'studio-noise30': studioWorld(0.3),
};

/** A world by name (default and unknown: coding). */
export const worldNamed = (name?: string): World => WORLDS[name ?? 'coding'] ?? CODING;
