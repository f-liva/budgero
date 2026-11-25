import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, appendFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { recordHalt, countHalts } from '../src/platform/halts.js';

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), 'bh-halts-')); });
let out: string[];
beforeEach(() => { out = []; vi.spyOn(process.stdout, 'write').mockImplementation(((s: string) => { out.push(s); return true; }) as never); });
afterEach(async () => { vi.restoreAllMocks(); await rm(dir, { recursive: true, force: true }); });

describe('halts', () => {
  it('countHalts counts only lines inside the window', async () => {
    const now = Date.parse('2026-11-25T12:00:00Z');
    const line = (ts: number, reason: string) => JSON.stringify({ ts: new Date(ts).toISOString(), reason }) + '\n';
    await appendFile(join(dir, 'halts.log'),
      line(now - 3_600_000, 'restore_loop') + line(now - 60_000, 'restore_loop') + line(now - 60_000, 'quarantine') + 'garbage\n');
    expect(await countHalts(dir, 'restore_loop', 600_000, now)).toBe(1);
    expect(await countHalts(dir, 'restore_loop', 7_200_000, now)).toBe(2);
    expect(out.filter((l) => l.includes('malformed')).length).toBe(2); // once per call
  });

  it('recordHalt appends and a missing log counts 0', async () => {
    expect(await countHalts(dir, 'quarantine', 60_000)).toBe(0);
    await recordHalt(dir, 'quarantine');
    expect(await countHalts(dir, 'quarantine', 60_000)).toBe(1);
  });
});
