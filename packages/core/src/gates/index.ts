import type { GateResult } from '../engine/types.js';
import type { GateFacts } from './facts.js';
import { G0, G1, G2 } from './g0-g2.js';
import { G3, G4, G5 } from './g3-g5.js';
import { G6, G7, G8 } from './g6-g8.js';

export type GateEvaluator = (f: GateFacts) => GateResult;
export const GATE_EVALUATORS: Record<string, GateEvaluator> = { ...G0, ...G1, ...G2, ...G3, ...G4, ...G5, ...G6, ...G7, ...G8 };
export function evaluatorMap(): Map<string, GateEvaluator> { return new Map(Object.entries(GATE_EVALUATORS)); }
export { stepData, type GateFacts } from './facts.js';
