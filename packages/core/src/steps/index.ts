import type { StepExecutor } from './context.js';
import { F0_EXECUTORS } from './f0.js';
import { F1_EXECUTORS } from './f1.js';
import { F2_EXECUTORS } from './f2.js';
import { F3_EXECUTORS } from './f3.js';
import { F4_EXECUTORS } from './f4.js';
import { F5_EXECUTORS } from './f5.js';
import { F6_EXECUTORS } from './f6.js';
import { F7_EXECUTORS } from './f7.js';
import { F8_EXECUTORS } from './f8.js';

export const ALL_EXECUTORS: StepExecutor[] = [...F0_EXECUTORS, ...F1_EXECUTORS, ...F2_EXECUTORS, ...F3_EXECUTORS, ...F4_EXECUTORS, ...F5_EXECUTORS, ...F6_EXECUTORS, ...F7_EXECUTORS, ...F8_EXECUTORS];
export function executorMap(list: StepExecutor[] = ALL_EXECUTORS): Map<string, StepExecutor> { return new Map(list.map((e) => [e.id, e])); }
export type { StepExecutor, StepContext } from './context.js';
