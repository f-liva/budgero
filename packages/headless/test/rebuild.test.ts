import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StateMachine } from '../src/state.js';
import { Mutex } from '../src/locks.js';
import { rebuild } from '../src/rebuild.js';
import { writeExitInfo, readExitInfo, clearExitInfo } from '../src/exit-info.js';
import { configureCrashPoints, crashAt } from '../src/crash-points.js';
import { FileChain } from '../src/platform/files.js';

let dir: string;
let exit: ReturnType<typeof vi.spyOn>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'bh-rebuild-'));
  vi.spyOn(process.stdout, 'write').mockImplementation((() => true) as never);
  exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

function makeCtx(code: 75 | 76 | 77, calls: string[], over: Record<string, unknown> = {}) {
  const sm = new StateMachine();
  sm.scheduleExit(code, 'why');
  const applyPhaseLock = new Mutex();
  const chain = new FileChain(join(dir, 'x.json'));
  vi.spyOn(chain, 'settled').mockImplementation(async () => { calls.push('chains'); });
  return {
    sm, applyPhaseLock, chains: [chain], dir, startedAt: Date.now() - 4_000,
    outboxSize: () => 2,
    answerInFlight: async () => { calls.push('answer'); },
    waitLandedDequeues: async (ms: number) => { calls.push('dequeues:' + ms); },
    coordinator: { halt: (r: string) => { calls.push('halt:' + r); } },
    ...over,
  };
}

describe('rebuild', () => {
  it('order is lock → answer → halt → chains → exit-info → exit', async () => {
    const calls: string[] = [];
    const ctx = makeCtx(75, calls);
    const release = await ctx.applyPhaseLock.acquire();
    exit.mockImplementation(((c: number) => { calls.push('exit-info:' + (readExitInfo(dir) ? 'yes' : 'no')); calls.push('exit:' + c); }) as never);
    void rebuild(ctx);
    await new Promise((r) => setTimeout(r, 10));
    expect(calls).toEqual([]);
    calls.push('lock-released');
    release();
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    expect(calls).toEqual(['lock-released', 'answer', 'halt:why', 'chains', 'exit-info:yes', 'exit:75']);
  });

  it('76 waits waitLandedDequeues before answerInFlight', async () => {
    const calls: string[] = [];
    void rebuild(makeCtx(76, calls));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(76));
    expect(calls).toEqual(['dequeues:30000', 'answer', 'halt:why', 'chains']);
  });

  it('a 75 scheduled during the 76 waits wins the exit code and reason', async () => {
    const calls: string[] = [];
    let release!: () => void;
    const ctx = makeCtx(76, calls, { waitLandedDequeues: () => new Promise<void>((r) => { release = r; }) });
    void rebuild(ctx);
    await vi.waitFor(() => expect(release).toBeDefined());
    expect(ctx.sm.scheduleExit(75, 'reordered')).toBe(true);
    release();
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(75));
    expect(readExitInfo(dir)?.reason).toBe('reordered');
  });

  it('a halt landing while chains.settled() is pending ⇒ no exit, no exit-info', async () => {
    const calls: string[] = [];
    const ctx = makeCtx(77, calls);
    let settle!: () => void;
    vi.spyOn(ctx.chains[0], 'settled').mockImplementation(() => new Promise<void>((r) => { settle = r; }));
    void rebuild(ctx);
    await vi.waitFor(() => expect(settle).toBeDefined());
    ctx.sm.halt('durable_write_failed');
    settle();
    await new Promise((r) => setTimeout(r, 10));
    expect(exit).not.toHaveBeenCalled();
    expect(readExitInfo(dir)).toBeFalsy();
  });

  it('a never-resolving waitLandedDequeues is bounded at 30 s', async () => {
    vi.useFakeTimers();
    try {
      const calls: string[] = [];
      void rebuild(makeCtx(76, calls, { waitLandedDequeues: () => new Promise<void>(() => {}) }));
      await vi.advanceTimersByTimeAsync(29_999);
      expect(calls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(exit).toHaveBeenCalledWith(76);
      expect(calls).toEqual(['answer', 'halt:why', 'chains']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('exit-info content {reason, outbox_size, uptime_s}', async () => {
    void rebuild(makeCtx(77, []));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(77));
    expect(JSON.parse(await readFile(join(dir, 'exit-info'), 'utf8'))).toEqual({ reason: 'why', outbox_size: 2, uptime_s: 4 });
  });

  it('an exception in coordinator.halt still writes exit-info and exits with the scheduled code', async () => {
    const calls: string[] = [];
    void rebuild(makeCtx(77, calls, { coordinator: { halt: () => { throw new Error('boom'); } } }));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(77));
    expect(readExitInfo(dir)).toMatchObject({ reason: 'why' });
  });

  it('second rebuild() call does not run the sequence twice', async () => {
    const calls: string[] = [];
    const ctx = makeCtx(75, calls);
    void rebuild(ctx);
    void rebuild(ctx);
    await vi.waitFor(() => expect(exit).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 10));
    expect(exit).toHaveBeenCalledTimes(1);
    expect(calls.filter((c) => c === 'answer')).toHaveLength(1);
  });

  it('throws when no exit is scheduled', async () => {
    const ctx = makeCtx(75, []);
    ctx.sm.halt('auth_failed');
    await expect(rebuild(ctx)).rejects.toThrow(/no exit scheduled/);
    expect(exit).not.toHaveBeenCalled();
  });

  it('writeExitInfo failure does not prevent process.exit', async () => {
    const calls: string[] = [];
    void rebuild(makeCtx(75, calls, { dir: join(dir, 'missing', 'sub') }));
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(75));
  });
});

describe('exit-info', () => {
  it('write / read / clear', () => {
    expect(readExitInfo(dir)).toBeUndefined();
    writeExitInfo(dir, { reason: 'r', outbox_size: 0, uptime_s: 1 });
    expect(readExitInfo(dir)).toEqual({ reason: 'r', outbox_size: 0, uptime_s: 1 });
    clearExitInfo(dir);
    clearExitInfo(dir);
    expect(readExitInfo(dir)).toBeUndefined();
  });
  it('writeExitInfo swallows a write failure', () => {
    expect(() => writeExitInfo(join(dir, 'nope'), { reason: 'r', outbox_size: 0, uptime_s: 0 })).not.toThrow();
  });
});

describe('crash-points', () => {
  it('crashAt exits 137 even if exit-info write throws', () => {
    configureCrashPoints({ dir: join(dir, 'nope'), point: 'snapshot_download' });
    crashAt('snapshot_download');
    expect(exit).toHaveBeenCalledWith(137);
  });
});
