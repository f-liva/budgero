import type { MutationPayload } from '@budgero/runtime';
import { log } from '../logging.js';
import type { Ledger, OpState } from '../platform/ledger.js';
import type { StateMachine } from '../state.js';

const DEQUEUED: ReadonlySet<OpState> = new Set(['acked', 'failed', 'skipped', 'dropped']);

export type WaitOutcome = 'all' | 'timeout' | 'reordered';

/**
 * §7.5.5 live ordering check, taken on the outbox dequeue observation: an op is "in order" only
 * if the server acked it with exactly base+i. Anything else (gap, 0, no recorded version = implicit
 * ack) means a peer mutation was ordered between ours ⇒ `reordered`.
 */
export class Verdicts {
  private readonly versions = new Map<string, number>(); // opId -> version from onMutationAck
  private readonly expected = new Map<string, number>(); // opId -> base + i
  private readonly listeners = new Set<() => void>();

  constructor(private readonly d: { ledger: Ledger; sm: StateMachine; onReordered(key: string): void }) {}

  onMutationAck(id: string, version: number): void {
    this.versions.set(id, version);
  }

  onEnqueued(entry: MutationPayload): Promise<void> {
    return this.d.ledger.setOpState(entry.id, { state: 'queued', entry });
  }

  /** The ops this execution issued, in send order. */
  expect(key: string, base: number, opIds: string[]): void {
    opIds.forEach((id, i) => this.expected.set(id, base + i + 1));
    log('debug', 'verdict: expecting versions', { record: key, base, count: opIds.length });
  }

  // no await before the upsert: the in-memory verdict, state and callback are synchronous (§7.5.5)
  async onDequeued(id: string, cause: 'ack' | 'drop'): Promise<void> {
    const version = this.versions.get(id);
    const want = this.expected.get(id);
    this.versions.delete(id);
    this.expected.delete(id);
    const rec = this.d.ledger.byOpId(id);
    const op = rec?.ops.find((o) => o.opId === id);
    // drop: the admin route already wrote `dropped`; a terminal op was settled by reconcile
    if (cause === 'drop' || !rec || !op || DEQUEUED.has(op.state)) return this.notify();
    op.state = 'acked';
    if (version !== undefined) op.version = version;
    let reordered = false;
    if (op.drained) op.result = null; // startup drain: plain ack, entry kept, no verdict
    else if (!rec.reordered) {
      // shortcut: an op with no expectation (never expect()'d in this process) is judged by its position in
      // the record; exact for a first execution, conservative (may flag reordered) for a re-execution
      const expectedVersion = want ?? rec.base + rec.ops.indexOf(op) + 1;
      reordered = version === undefined || version === 0 || version !== expectedVersion;
    }
    if (reordered) {
      rec.reordered = true;
      for (const o of rec.ops) {
        if (!o.create) continue;
        o.result = null;
        o.requery = true;
      }
      log('warn', 'write reordered: a peer mutation was ordered between ours', { record: rec.key, opId: id, version, expected: want });
    }
    const write = this.d.ledger.upsert(rec); // in-memory update is synchronous
    if (reordered) {
      this.d.sm.set('draining', 'reordered');
      this.d.onReordered(rec.key);
    }
    await write;
    this.notify();
  }

  waitDequeued(opIds: string[], ms: number): Promise<WaitOutcome> {
    return new Promise((resolve) => {
      const check = () => {
        const ops = opIds.map((id) => this.d.ledger.byOpId(id));
        const outcome: WaitOutcome | undefined = ops.some((r) => r?.reordered)
          ? 'reordered'
          : ops.every((r, i) => DEQUEUED.has(r?.ops.find((o) => o.opId === opIds[i])?.state ?? 'acked'))
            ? 'all'
            : undefined;
        if (outcome) done(outcome);
      };
      const done = (outcome: WaitOutcome) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve(outcome);
      };
      const timer = setTimeout(() => done('timeout'), ms);
      this.listeners.add(check);
      check();
    });
  }

  private notify(): void {
    for (const l of [...this.listeners]) l();
  }
}
