import { log } from './logging.js';
import type { Mutex } from './locks.js';
import type { StateMachine } from './state.js';
import type { FileChain } from './platform/files.js';
import { writeExitInfo } from './exit-info.js';

export interface RebuildCtx {
  sm: StateMachine;
  applyPhaseLock: Mutex;
  chains: FileChain[];
  coordinator: { halt(reason: string): void };
  dir: string;
  startedAt: number;
  outboxSize(): number;
  answerInFlight(): Promise<void>;
  waitLandedDequeues?(timeoutMs: number): Promise<void>;
}

const running = new WeakMap<StateMachine, Promise<never>>();

// §7.6: the in-memory DB is rebuilt by exiting with the scheduled code; the supervisor relaunches.
export function rebuild(ctx: RebuildCtx): Promise<never> {
  const existing = running.get(ctx.sm);
  if (existing) return existing;
  const scheduled = ctx.sm.scheduled;
  if (!scheduled) return Promise.reject(new Error('rebuild: no exit scheduled'));
  const p = run(ctx, scheduled.code, scheduled.reason);
  running.set(ctx.sm, p);
  return p;
}

async function run(ctx: RebuildCtx, code: number, reason: string): Promise<never> {
  log('info', 'rebuild start', { code, reason });
  try {
    await ctx.applyPhaseLock.waitIdle();
    log('debug', 'rebuild: apply phase idle');
    if (code === 76) {
      if (ctx.waitLandedDequeues) {
        let timer: NodeJS.Timeout | undefined;
        // enforce the 30 s bound here: a callee that never resolves must not hang the rebuild
        await Promise.race([ctx.waitLandedDequeues(30_000), new Promise<void>((r) => { timer = setTimeout(r, 30_000); })]);
        clearTimeout(timer);
      }
      log('debug', 'rebuild: landed dequeues settled');
    }
    await ctx.answerInFlight();
    log('debug', 'rebuild: in-flight answered');
    ctx.coordinator.halt(reason);
    log('debug', 'rebuild: coordinator halted');
    await Promise.all(ctx.chains.map((c) => c.settled()));
    log('debug', 'rebuild: file chains settled');
  } catch (err) {
    log('error', 'rebuild step failed, exiting anyway', { err, code, reason });
  } finally {
    if (ctx.sm.haltReason !== undefined) {
      // a terminal halt is never turned into a 77: stay alive in halted (status/503), no exit-info
      log('info', 'rebuild cancelled by halt, process stays halted', { code, reason, halt: ctx.sm.haltReason });
    } else {
      // a 75 landing during the waits replaces the 76/77; fallback because coordinator.halt may clear it
      ({ code, reason } = ctx.sm.scheduled ?? { code, reason });
      let outbox = -1; // -1 = outboxSize() threw
      try { outbox = ctx.outboxSize(); } catch { /* exit regardless */ }
      writeExitInfo(ctx.dir, { reason, outbox_size: outbox, uptime_s: Math.round((Date.now() - ctx.startedAt) / 1000) });
      log('info', 'rebuild exit', { code, reason });
      process.exit(code);
    }
  }
  return new Promise<never>(() => {}); // reached when halted, or when process.exit is stubbed
}
