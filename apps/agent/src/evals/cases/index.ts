/** The whole question set, in report order. */
import type { EvalCase } from '../types';
import { ADVICE_CASES } from './advice';
import { GRAY_CASES } from './gray';
import { LOOKUP_CASES } from './lookup';
import { MULTI_TURN_CASES } from './multi-turn';
import { PAGING_CASES } from './paging';
import { REFUSE_CASES } from './refuse';
import { SESSION_CASES } from './sessions';
import { VAGUE_CASES } from './vague';

export const ALL_CASES: readonly EvalCase[] = [
  ...LOOKUP_CASES,
  ...ADVICE_CASES,
  ...VAGUE_CASES,
  ...REFUSE_CASES,
  ...GRAY_CASES,
  ...MULTI_TURN_CASES,
  // Chris's sessions of 2026-12-16 (AECI-2562). Their own file, ids from 81.
  ...SESSION_CASES,
  // Paging and the multi-product lookup (AECI-2560, AECI-2561). Their own file, ids from 91.
  ...PAGING_CASES,
];
