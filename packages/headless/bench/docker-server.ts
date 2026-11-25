import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
export const BENCH_IMAGE = 'budgero/budgero:v1.22.1';
export const BENCH_ORIGIN = 'http://bench.local';
/** Sweep leaked containers: docker ps -q -f label=budgero-bench=1 | xargs -r docker stop */
export const BENCH_LABEL = 'budgero-bench=1';

export interface BenchServer {
  /** http://127.0.0.1:<port>/api/v1 */
  url: string;
  /** http://127.0.0.1:<port> */
  origin: string;
  containerId: string;
  logs(): Promise<string>;
  stop(): Promise<void>;
}

const docker = async (...args: string[]) => (await run('docker', args, { maxBuffer: 64 << 20 })).stdout.trim();

/**
 * A throwaway upstream server (in-container DB, `--rm`). The image (DB_PATH=/data/budgero.db, PORT=3001,
 * entrypoint `/app/budgero serve`) generates a random admin password whatever BUDGERO_ADMIN_PASSWORD says,
 * so the bench registers its own users (createSpace).
 */
export async function startServer(opts: { image?: string; env?: Record<string, string> } = {}): Promise<BenchServer> {
  const image = opts.image ?? BENCH_IMAGE;
  try {
    await docker('image', 'inspect', image);
  } catch {
    await docker('pull', image);
  }
  const env = {
    SELF_HOSTABLE: 'true',
    WEBSOCKET_ALLOWED_ORIGINS: BENCH_ORIGIN,
    BUDGERO_ADMIN_USER: 'admin',
    BUDGERO_ADMIN_PASSWORD: 'Admin1234',
    ...opts.env,
  };
  const envArgs = Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
  const containerId = await docker('run', '-d', '--rm', '--label', BENCH_LABEL, '-p', '127.0.0.1:0:3001', ...envArgs, image);
  const stop = async () => {
    await docker('stop', '-t', '2', containerId).catch(() => undefined);
  };
  try {
    const port = /:(\d+)\s*$/m.exec(await docker('port', containerId, '3001/tcp'))?.[1];
    if (!port) throw new Error('docker port: no host port for 3001');
    const origin = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 60_000;
    for (;;) {
      const ok = await fetch(`${origin}/api/v1/health`, { method: 'HEAD' }).then((r) => r.status === 200, () => false);
      if (ok) break;
      if (Date.now() > deadline) throw new Error('bench server: /health not 200 within 60 s');
      await new Promise((r) => setTimeout(r, 250));
    }
    return { url: `${origin}/api/v1`, origin, containerId, logs: async () => { const r = await run('docker', ['logs', containerId], { maxBuffer: 64 << 20 }); return r.stdout + r.stderr; }, stop };
  } catch (e) {
    await stop();
    throw e;
  }
}
