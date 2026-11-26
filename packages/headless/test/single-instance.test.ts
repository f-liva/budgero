import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireWorkerLock } from '../src/single-instance.js';

let dir: string;
const NOW = 1_000_000_000;
const me = (over: Partial<Parameters<typeof acquireWorkerLock>[1]> = {}) => ({
  hostname: 'h1', pid: 10, now: () => NOW, isAlive: () => false, ...over,
});
const lockFile = () => join(dir, 'worker.lock');
const put = (o: object) => writeFile(lockFile(), JSON.stringify(o));
const read = async () => JSON.parse(await readFile(lockFile(), 'utf8'));
const held: { stopHeartbeat(): void }[] = [];
const acquire = async (m = me()) => { const l = await acquireWorkerLock(dir, m); held.push(l); return l; };

beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'bh-lock-')); });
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
  it('same hostname, live pid other than ours: config:locked', async () => {
    await put({ hostname: 'h1', pid: 99, heartbeatAt: NOW });
    await expect(acquire(me({ isAlive: () => true }))).rejects.toMatchObject({ reason: 'config:locked' });
  });
  it('other hostname, heartbeat 10 s old: config:locked', async () => {
    await put({ hostname: 'h2', pid: 99, heartbeatAt: NOW - 10_000 });
    await expect(acquire()).rejects.toMatchObject({ reason: 'config:locked' });
  });
  it('other hostname, heartbeat 61 s old: acquired', async () => {
    await put({ hostname: 'h2', pid: 99, heartbeatAt: NOW - 61_000 });
    await acquire();
    expect((await read()).hostname).toBe('h1');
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
