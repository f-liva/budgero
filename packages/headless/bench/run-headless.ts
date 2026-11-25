import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { HeadlessConfig, Role } from '../src/config.js';
import { BENCH_ORIGIN } from './docker-server.js';

const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)));
const BUNDLE = join(PKG, 'dist/headless.mjs');
const run = promisify(execFile);

export type StatusBody = { state: string; reason: string | null; cursor: number | null; [k: string]: unknown };
export interface LogLine { ts: string; code: number; reason: string; outbox_size: number }

export interface RunHeadlessOpts {
  dir: string;
  config: Partial<HeadlessConfig> & Pick<HeadlessConfig, 'url' | 'user' | 'spaceId' | 'budgetId'>;
  secrets: { password: string; spaceKeyB64: string; /** `tokens` file content */ tokens: string };
  crashAt?: string;
  bench?: boolean;
  backoffMs?: number;
  port?: number;
  /** Echo the worker/supervisor output to this process's stderr. */
  echo?: boolean;
  /** Test seam: worker command line instead of the bundle (e.g. `sh scripts/stub-worker.sh`). */
  worker?: string;
}

export interface HeadlessHandle {
  proc: ChildProcess;
  port: number;
  /** argv of the latest supervisor spawn. */
  spawnArgs(): string[];
  /** Everything the supervisor and the worker printed, across relaunches. */
  output(): string;
  status(): Promise<StatusBody>;
  waitState(state: string, timeoutMs: number): Promise<void>;
  /** Exit code of the supervisor (entrypoint.sh) process. */
  waitExitCode(timeoutMs: number): Promise<number>;
  rebuildsLog(): Promise<LogLine[]>;
  haltsLog(): Promise<Array<{ ts: string; reason: string }>>;
  exitInfo(): Promise<{ reason: string; outbox_size: number; uptime_s: number } | undefined>;
  debugDb(): Promise<Uint8Array>;
  token(role: Role): string;
  /** Signals the worker (the supervisor's child); no-op when the supervisor is gone. */
  kill(signal?: NodeJS.Signals): Promise<void>;
  /** Stops the supervisor if it still runs (it stays down on 137 by spec) and spawns it again on the same dir/port. */
  relaunch(opts?: { crashAt?: string }): Promise<void>;
  stop(): Promise<void>;
}

export const BENCH_TOKENS = 'r:read:bench-read-token-0123456789\nw:write:bench-write-token-0123456789\na:admin:bench-admin-token-0123456789\n';

async function freePort(): Promise<number> {
  return new Promise((ok, ko) => {
    const s = createServer();
    s.once('error', ko);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => ok(port));
    });
  });
}

/** entrypoint.sh argv; `crashAt` is per spawn (a relaunch without one must not crash again). */
export function supervisorArgs(o: { dir: string; port: number; backoffMs?: number; bench?: boolean; crashAt?: string; worker?: string }): string[] {
  const workerArgs = [...(o.bench === false ? [] : ['--bench']), ...(o.crashAt ? [`--crash-at=${o.crashAt}`] : [])];
  return [
    join(PKG, 'scripts/entrypoint.sh'),
    '--config-dir', o.dir, '--backoff-ms', String(o.backoffMs ?? 50), '--port', String(o.port),
    '--cgi-dir', join(PKG, 'scripts'),
    '--worker', o.worker ?? `node ${BUNDLE}`, '--', ...workerArgs,
  ];
}

const readLines = async <T>(path: string): Promise<T[]> => {
  const text = await readFile(path, 'utf8').catch(() => '');
  return text.split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as T);
};

/** Writes config + 0600 secrets into `dir` and starts entrypoint.sh supervising the bundled worker. */
export async function runHeadless(opts: RunHeadlessOpts): Promise<HeadlessHandle> {
  // built once by the vitest globalSetup (test/bench.global-setup.ts) when HEADLESS_BENCH is set
  if (!opts.worker && !existsSync(BUNDLE)) throw new Error(`${BUNDLE} missing: run with HEADLESS_BENCH=1 (globalSetup builds it)`);
  const { dir } = opts;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const port = opts.port ?? opts.config.port ?? (await freePort());
  const config: HeadlessConfig = { readOnly: true, allowDestructive: false, ...opts.config, port };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config, null, 2));
  for (const [name, content] of [['password', opts.secrets.password], ['space.key', opts.secrets.spaceKeyB64], ['tokens', opts.secrets.tokens]] as const) {
    const p = join(dir, name);
    await writeFile(p, content, { mode: 0o600 });
    await chmod(p, 0o600); // writeFile's mode applies only on creation
  }
  const tokens = new Map(opts.secrets.tokens.split('\n').filter(Boolean).map((l) => { const [, role, t] = l.split(':'); return [role as Role, t!]; }));
  const base = `http://127.0.0.1:${port}`;
  let out = '';
  let proc!: ChildProcess;
  let exited!: Promise<number>;
  let args: string[] = [];

  const spawnSupervisor = (crashAt: string | undefined) => {
    args = supervisorArgs({ dir, port, backoffMs: opts.backoffMs, bench: opts.bench, crashAt, worker: opts.worker });
    proc = spawn('bash', args, { cwd: PKG /* sql.js wasm: process.cwd()/node_modules (node-sqljs-adapter) */, env: { ...process.env, BUDGERO_ORIGIN: BENCH_ORIGIN }, stdio: ['ignore', 'pipe', 'pipe'] });
    const collect = (b: Buffer) => {
      out += b.toString();
      if (opts.echo) process.stderr.write(b);
    };
    proc.stdout!.on('data', collect);
    proc.stderr!.on('data', collect);
    const p = proc;
    exited = new Promise((r) => p.once('exit', (code, sig) => r(code ?? (sig === 'SIGKILL' ? 137 : 128))));
  };
  spawnSupervisor(opts.crashAt);

  const get = async (path: string, role: Role = 'admin') =>
    fetch(base + path, { headers: { authorization: `Bearer ${tokens.get(role)}` }, signal: AbortSignal.timeout(5000) });
  const status = async (): Promise<StatusBody> => (await get('/v1/status')).json() as Promise<StatusBody>;
  const alive = () => proc.exitCode === null && proc.signalCode === null;

  const handle: HeadlessHandle = {
    get proc() { return proc; },
    port,
    spawnArgs: () => [...args],
    output: () => out,
    status,
    async waitState(state, timeoutMs) {
      const end = Date.now() + timeoutMs;
      let last: unknown;
      for (;;) {
        try {
          const s = await status();
          last = s;
          if (s.state === state) return;
        } catch (e) {
          last = (e as Error).message; // not listening yet / between relaunches
        }
        if (Date.now() > end) throw new Error(`headless: state ${state} not reached in ${timeoutMs} ms; last ${JSON.stringify(last)}`);
        await new Promise((r) => setTimeout(r, 100));
      }
    },
    async waitExitCode(timeoutMs) {
      let t: NodeJS.Timeout | undefined;
      const timeout = new Promise<never>((_, ko) => { t = setTimeout(() => ko(new Error(`headless: supervisor still running after ${timeoutMs} ms`)), timeoutMs); });
      try {
        return await Promise.race([exited, timeout]);
      } finally {
        clearTimeout(t);
      }
    },
    rebuildsLog: () => readLines<LogLine>(join(dir, 'rebuilds.log')),
    haltsLog: () => readLines<{ ts: string; reason: string }>(join(dir, 'halts.log')),
    async exitInfo() {
      return JSON.parse(await readFile(join(dir, 'exit-info'), 'utf8').catch(() => 'null')) ?? undefined;
    },
    async debugDb() {
      const res = await get('/v1/debug/db');
      if (res.status !== 200) throw new Error(`GET /v1/debug/db: ${res.status}`);
      return new Uint8Array(await res.arrayBuffer());
    },
    token: (role) => tokens.get(role)!,
    async kill(signal = 'SIGKILL') {
      // the worker is the supervisor's child: SIGKILL the worker so the supervisor sees 137
      if (!alive()) return;
      await run('pkill', [`-${signal.replace(/^SIG/, '')}`, '-P', String(proc.pid)]).catch(() => undefined); // exit 1 = no child
    },
    async relaunch(o = {}) {
      await handle.stop(); // a supervisor that stayed down (137) still runs: TERM it first
      spawnSupervisor(o.crashAt);
    },
    async stop() {
      if (!alive()) return;
      proc.kill('SIGTERM');
      const code = await Promise.race([exited, new Promise<null>((r) => setTimeout(() => r(null), 10_000))]);
      if (code === null) {
        await run('pkill', ['-KILL', '-P', String(proc.pid)]).catch(() => undefined);
        proc.kill('SIGKILL');
        await exited;
      }
    },
  };
  return handle;
}
