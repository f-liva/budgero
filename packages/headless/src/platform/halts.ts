import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { HaltReason } from '../exit-codes.js';
import { log } from '../logging.js';
import { appendLog } from './files.js';

export type HaltLogReason = HaltReason | 'quarantine' | 'restore_inproc';

export function recordHalt(dir: string, reason: HaltLogReason): Promise<void> {
  return appendLog(join(dir, 'halts.log'), { ts: new Date().toISOString(), reason });
}

export async function countHalts(dir: string, reason: HaltLogReason, windowMs: number, now = Date.now()): Promise<number> {
  let text: string;
  try {
    text = await readFile(join(dir, 'halts.log'), 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw e;
  }
  let count = 0;
  let warned = false;
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const h = JSON.parse(line) as { ts: string; reason: string };
      if (h.reason === reason && Date.parse(h.ts) >= now - windowMs) count++;
    } catch {
      if (!warned) log('warn', 'halts.log: skipping malformed line');
      warned = true;
    }
  }
  return count;
}
