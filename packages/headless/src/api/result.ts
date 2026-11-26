import type { HeadlessState } from '../state.js';
import type { IncomingMessage } from 'node:http';
import type { ApiCtx } from '../startup.js';

export interface Result {
  status: number;
  body: unknown;
}
export type Kind = 'healthz' | 'status' | 'mutation' | 'read' | 'write' | 'admin';
export interface Route {
  method: string;
  path: RegExp;
  kind: Kind;
  /** For admin routes: the §7.3 states where the handler runs (else 409). */
  states?: readonly HeadlessState[];
  handle(ctx: ApiCtx, params: string[], query: URLSearchParams, req?: IncomingMessage): Result | Promise<Result>;
}

export const json = (status: number, body: unknown): Result => ({ status, body });
export const NOT_FOUND = json(404, { error: 'not_found' });
export const NOT_READY = json(503, { error: 'not_ready' });
