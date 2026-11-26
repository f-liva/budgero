import { readFileSync, rmSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { ConfigError } from './errors.js';
import { FileChain } from './platform/files.js';

export interface LockMe {
  hostname: string;
  pid: number;
  now(): number;
  isAlive(pid: number): boolean;
}
interface LockBody { hostname: string; pid: number; heartbeatAt: number }

const STALE_MS = 60_000;
const HEARTBEAT_MS = 15_000;

export const realLockMe = (): LockMe => ({
  hostname: osHostname(),
  pid: process.pid,
  now: () => Date.now(),
  isAlive: (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'EPERM'; // ESRCH ⇒ dead
    }
  },
});

function readLock(path: string): LockBody | undefined {
  try {
    const b = JSON.parse(readFileSync(path, 'utf8')) as LockBody;
    return typeof b.hostname === 'string' && typeof b.pid === 'number' && typeof b.heartbeatAt === 'number' ? b : undefined;
  } catch {
    return undefined; // absent or corrupt: nobody holds it
  }
}

/** One worker per config dir. Hostname is part of the identity: containers sharing a bind have separate pid namespaces. */
export async function acquireWorkerLock(dir: string, me: LockMe): Promise<{ release(): void; stopHeartbeat(): void }> {
  const path = join(dir, 'worker.lock');
  const cur = readLock(path);
  if (cur) {
    const ours = cur.hostname === me.hostname && cur.pid === me.pid;
    const deadLocal = cur.hostname === me.hostname && !me.isAlive(cur.pid);
    if (!ours && !deadLocal && me.now() - cur.heartbeatAt <= STALE_MS) throw new ConfigError('config:locked');
  }
  const chain = new FileChain(path);
  const beat = () => chain.write({ hostname: me.hostname, pid: me.pid, heartbeatAt: me.now() } satisfies LockBody);
  await beat();
  let inFlight = false; // a slow disk must not queue up writes
  const timer = setInterval(() => {
    if (inFlight) return;
    inFlight = true;
    void beat().catch(() => {}).finally(() => { inFlight = false; });
  }, HEARTBEAT_MS);
  timer.unref();
  return {
    stopHeartbeat: () => clearInterval(timer),
    release() {
      clearInterval(timer);
      const now = readLock(path);
      if (now?.hostname === me.hostname && now.pid === me.pid) rmSync(path, { force: true });
    },
  };
}
