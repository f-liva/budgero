// Stand-in for `@shared/runtime/global` (aliased): the op-code registry reads the runtime through
// getRuntime(). It touches services() (op handlers via S(), legacy-format checks) and
// services().mutationHistory's id-reuse API (REDO_WITH_IDS); UndoStore reads mutationsRouter().
import type { Services } from '@budgero/core/browser';

export class MissingServiceError extends Error {
  constructor(readonly service: string) {
    super(`headless runtime is missing ${service}`);
    this.name = 'MissingServiceError';
  }
}

export interface HeadlessRuntime {
  services(): Services;
  mutationsRouter(): unknown;
}

let runtime: HeadlessRuntime | null = null;

const ID_REUSE = ['idCounters', 'allocatedIds', 'withReusedIds'] as const;

/** Validated at startup: the registry swallows a missing id-reuse API, so redo ids would silently differ. */
export function setHeadlessRuntime(rt: HeadlessRuntime): void {
  if (typeof rt?.services !== 'function') throw new MissingServiceError('services()');
  if (typeof rt.mutationsRouter !== 'function') throw new MissingServiceError('mutationsRouter()');
  const history = (rt.services() as unknown as { mutationHistory?: Record<string, unknown> })?.mutationHistory;
  for (const m of ID_REUSE) {
    if (typeof history?.[m] !== 'function') throw new MissingServiceError(`mutationHistory.${m}`);
  }
  runtime = rt;
}

export function getRuntime(): HeadlessRuntime | null {
  return runtime;
}
