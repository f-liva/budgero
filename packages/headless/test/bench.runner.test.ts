import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { BENCH_TOKENS, runHeadless, supervisorArgs, type HeadlessHandle } from '../bench/run-headless.js';

const STUB = `sh ${fileURLToPath(new URL('../scripts/stub-worker.sh', import.meta.url))}`;
let h: HeadlessHandle | undefined;
let dir: string | undefined;
afterEach(async () => {
  await h?.stop();
  h = undefined;
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('bench runHeadless (stub worker, no docker)', () => {
  it('supervisorArgs adds --crash-at only when given', () => {
    expect(supervisorArgs({ dir: '/d', port: 1, crashAt: 'snapshot_download' })).toContain('--crash-at=snapshot_download');
    expect(supervisorArgs({ dir: '/d', port: 1 }).some((a) => a.startsWith('--crash-at'))).toBe(false);
  });

  it('relaunch() drops the initial crash point; relaunch({crashAt}) sets a new one', async () => {
    dir = await mkdtemp(join(tmpdir(), 'hl-runner-'));
    h = await runHeadless({
      dir, worker: STUB, crashAt: 'snapshot_download',
      config: { url: 'http://127.0.0.1:9/api/v1', user: 'u', spaceId: 's', budgetId: 1 },
      secrets: { password: 'pw', spaceKeyB64: Buffer.alloc(32).toString('base64'), tokens: BENCH_TOKENS },
    });
    expect(h.spawnArgs()).toContain('--crash-at=snapshot_download');
    for (const f of ['password', 'space.key', 'tokens']) expect((await stat(join(dir, f))).mode & 0o777).toBe(0o600);
    await h.relaunch();
    expect(h.spawnArgs().some((a) => a.startsWith('--crash-at'))).toBe(false);
    await h.relaunch({ crashAt: 'create_database' });
    expect(h.spawnArgs()).toContain('--crash-at=create_database');
  });
});
