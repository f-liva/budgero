import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { roleAllows, type Role, type Token } from '../config.js';
import { log } from '../logging.js';
import type { ApiCtx, ApiServer } from '../startup.js';
import { json, NOT_FOUND, NOT_READY, type Kind, type Result, type Route } from './result.js';
import { adminRoutes } from './routes-admin.js';
import { readRoutes, readsOpen } from './routes-read.js';
import { writeRoutes } from './routes-write.js';
import { statusRoutes, trackLiveSince } from './routes-status.js';

const ROUTES: Route[] = [...statusRoutes, ...readRoutes, ...adminRoutes, ...writeRoutes];
const NEED: Record<Exclude<Kind, 'healthz'>, Role> = { status: 'read', mutation: 'read', read: 'read', write: 'write', admin: 'admin' };

/** Constant-time over every configured token: no early exit, lengths equalised before compare. */
export function matchToken(header: string | undefined, tokens: Token[]): Token | undefined {
  const m = /^Bearer ([^\s]+)$/i.exec(header ?? ''); // scheme is case-insensitive (RFC 9110)
  if (!m) return undefined;
  const given = Buffer.from(m[1]!);
  let found: Token | undefined;
  for (const t of tokens) {
    const want = Buffer.from(t.token);
    const len = Math.max(given.length, want.length);
    const a = Buffer.alloc(len);
    const b = Buffer.alloc(len);
    given.copy(a);
    want.copy(b);
    const same = timingSafeEqual(a, b) && given.length === want.length;
    if (same && !found) found = t;
  }
  return found;
}

type Hit = { kind: Kind; route?: Route; params: string[] };

function find(method: string, path: string): Hit | undefined {
  for (const route of ROUTES) {
    const m = route.path.exec(path);
    if (!m || route.method !== method) continue;
    try {
      return { kind: route.kind, route, params: m.slice(1).map(decodeURIComponent) };
    } catch {
      return undefined; // malformed %-escape
    }
  }
  // writes without a route yet still answer by the §7.3 table
  if (method !== 'GET' && path.startsWith('/v1/') && !path.startsWith('/v1/admin/')) return { kind: 'write', params: [] };
  return undefined;
}

/** §7.3: route × state, then auth, then the handler. */
async function dispatch(ctx: ApiCtx, req: IncomingMessage): Promise<Result> {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const hit = find(req.method ?? 'GET', url.pathname);
  if (!hit) return NOT_FOUND;
  const { kind, route, params } = hit;
  const state = ctx.sm.state;
  const run = () => route!.handle(ctx, params, url.searchParams, req);
  if (kind === 'healthz') return run();
  if (state === 'not_configured') {
    if (kind === 'status') return run(); // no auth: there are no tokens yet
    return kind === 'read' || kind === 'write' ? NOT_READY : NOT_FOUND;
  }
  const token = matchToken(req.headers.authorization, ctx.tokens);
  if (!token) return json(401, { error: 'unauthorized' });
  if (!roleAllows(token.role, NEED[kind])) return json(403, { error: 'role' });
  // §7.8: read-only has no write routes. Without this a write applied in memory, queued unsendable (send-window
  // refuses it) and the next start exited 1 outbox_in_readonly. After auth, so a bad token is still a 401.
  if (kind === 'write' && ctx.config?.readOnly) return json(403, { error: 'read_only' });
  if (kind === 'write' && !route) return NOT_READY;
  if (kind === 'read' && !readsOpen(ctx)) return NOT_READY;
  if (kind === 'admin') {
    if (state === 'shutting_down') return json(503, { error: 'shutting_down' });
    if (route!.states && !route!.states.includes(state)) return json(409, { error: 'state' });
  }
  return run();
}

function send(res: ServerResponse, r: Result): void {
  const binary = r.body instanceof Uint8Array;
  const body = binary ? (r.body as Uint8Array) : JSON.stringify(r.body);
  res.writeHead(r.status, { 'content-type': binary ? 'application/octet-stream' : 'application/json', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

export async function startApi(ctx: ApiCtx): Promise<ApiServer & { port: number }> {
  trackLiveSince(ctx);
  const server = createServer((req, res) => {
    // bodies are read only by write handlers (never logged); resume discards whatever is left
    dispatch(ctx, req).finally(() => req.resume()).then(
      (r) => send(res, r),
      (err) => {
        log('error', 'api handler failed', { err, route: new URL(req.url ?? '/', 'http://localhost').pathname });
        send(res, json(500, { error: 'internal' }));
      },
    );
  });
  server.headersTimeout = 20_000; // a slow body must not hold a socket for the 300 s default
  server.requestTimeout = 30_000;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    // '::' is dual-stack: Lazycat containers resolve localhost and *.lzcapp names to IPv6 first
    server.listen(ctx.port, '::', () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  log('info', 'api listening', { port });
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
