import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

// M2 appends its write points here.
export const CRASH_POINTS = ['snapshot_download', 'create_database', 'before_catchup_settled', 'ws_before_apply'] as const;
export type CrashPoint = (typeof CRASH_POINTS)[number];

let config: { dir: string; point?: CrashPoint } | undefined;
let startedAt = Date.now();

export function configureCrashPoints(opts: { dir: string; point?: CrashPoint }): void {
  config = opts;
  startedAt = Date.now();
}

export function crashAt(point: CrashPoint): void {
  if (!config || config.point !== point) return;
  // Sync write: process.exit(137) follows immediately, nothing async survives.
  writeFileSync(
    join(config.dir, 'exit-info'),
    JSON.stringify({ reason: 'crash_at:' + point, outbox_size: 0, uptime_s: Math.round((Date.now() - startedAt) / 1000) }),
  );
  process.exit(137);
}
