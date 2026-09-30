// The Learning Lab's worlds by name: coding (src/lab/world.ts), support and ops (worlds/).

import { CODING, type World } from '../world.ts';
import { OPS } from './ops.ts';
import { SUPPORT } from './support.ts';

export const WORLDS: Record<string, World> = { coding: CODING, support: SUPPORT, ops: OPS };

/** A world by name (default and unknown: coding). */
export const worldNamed = (name?: string): World => WORLDS[name ?? 'coding'] ?? CODING;
