import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireWorkerLock, realLockMe } from '../src/single-instance.js';

let dir: string;
const NOW = 1_000_000_000;
let clock = NOW;
let onSleep: (() => void) | undefined; // e.g. a live holder refreshing its heartbeat
const me = (over: Partial<Parameters<typeof acquireWorkerLock>[1]> = {}) => ({
  hostname: 'h1', pid: 10, now: () => clock, isAlive: () => false,
  sleep: async (ms: number) => { clock += ms; onSleep?.(); }, ...over,
});
const lockFile = () => join(dir, 'worker.lock');
const put = (o: object) => writeFile(lockFile(), JSON.stringify(o));
const read = async () => JSON.parse(await readFile(lockFile(), 'utf8'));
const held: { stopHeartbeat(): void }[] = [];
const acquire = async (m = me()) => { const l = await acquireWorkerLock(dir, m); held.push(l); return l; };

beforeEach(async () => { clock = NOW; onSleep = undefined; dir = await mkdtemp(join(tmpdir(), 'bh-lock-')); });
afterEach(async () => { held.splice(0).forEach((l) => l.stopHeartbeat()); await rm(dir, { recursive: true, force: true }); });

describe('acquireWorkerLock', () => {
  it('absent: acquired, file has our hostname/pid', async () => {
    await acquire();
    expect(await read()).toMatchObject({ hostname: 'h1', pid: 10, heartbeatAt: NOW });
  });
  it('same hostname, dead pid: acquired', async () => {
    await put({ hostname: 'h1', pid: 99, heartbeatAt: NOW });
    await acquire();
    expect((await read()).pid).toBe(10);
  });
  it('same hostname, a live worker keeping its heartbeat fresh for 75 s: config:locked', async () => {
    await put({ hostname: 'h1', pid: 99, heartbeatAt: NOW });
    onSleep = () => writeFileSync(lockFile(), JSON.stringify({ hostname: 'h1', pid: 99, heartbeatAt: clock }));
    await expect(acquire(me({ isAlive: () => true }))).rejects.toMatchObject({ reason: 'config:locked' });
    expect(clock - NOW).toBeGreaterThanOrEqual(75_000); // it waited before giving up
  });
  it('other hostname, heartbeat 10 s old and never refreshed (container just replaced): waits, then acquires', async () => {
    await put({ hostname: 'h2', pid: 99, heartbeatAt: NOW - 10_000 });
    await acquire();
    expect((await read()).hostname).toBe('h1');
    expect(clock - NOW).toBeGreaterThan(50_000);
    expect(clock - NOW).toBeLessThanOrEqual(75_000);
  });
  it('same hostname, same pid number reused by another process in a fresh container: acquired at once (isAlive means "is a worker")', async () => {
    await put({ hostname: 'h1', pid: 36, heartbeatAt: NOW });
    await acquire(me({ pid: 40 })); // isAlive(36) false: pid 36 exists but is not a headless worker
    expect((await read()).pid).toBe(40);
    expect(clock).toBe(NOW);
  });
  it('other hostname, heartbeat 61 s old: acquired', async () => {
    await put({ hostname: 'h2', pid: 99, heartbeatAt: NOW - 61_000 });
    await acquire();
    expect((await read()).hostname).toBe('h1');
  });
  it('release during an in-flight heartbeat leaves no file behind', async () => {
    let finish!: () => void;
    const l = await acquire(me({ heartbeatMs: 5 } as never));
    void finish;
    await new Promise((r) => setTimeout(r, 30)); // a few heartbeats have run
    l.release();
    await new Promise((r) => setTimeout(r, 30)); // any write in flight at release time has landed
    expect(existsSync(lockFile())).toBe(false);
  });
  it('realLockMe().isAlive: true only for a process running headless.mjs', async () => {
    expect(realLockMe().isAlive(process.pid)).toBe(false); // vitest, not the worker
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{},5000)', '/app/dist/headless.mjs'], { stdio: 'ignore' });
    try {
      await new Promise((r) => setTimeout(r, 100));
      expect(realLockMe().isAlive(child.pid!)).toBe(true);
    } finally { child.kill(); }
    expect(realLockMe().isAlive(2 ** 22 + 7)).toBe(false); // no such pid
  });
  it('release removes our file but leaves one another worker took over', async () => {
    const l = await acquire();
    l.release();
    expect(existsSync(lockFile())).toBe(false);
    const l2 = await acquire();
    await put({ hostname: 'h2', pid: 5, heartbeatAt: NOW });
    l2.release();
    expect((await read()).hostname).toBe('h2');
  });
});
