import {
  InMemoryQueueStorage,
  RuntimeCoordinator,
  SNAPSHOT_DATA_FORMAT_VERSION,
  SYNC_PROTOCOL_VERSION,
  type MutationSpec,
  type RuntimeCoordinatorDeps,
  type SpaceSummary,
} from '@budgero/runtime';
import type { Services } from '@budgero/core/browser';
import type { NodeSqlJsAdapter } from '@budgero/core/database/node-sqljs-adapter.js';
import { executeMutationOp, getInvalidatesForOp, getUndoSpec, isUnrecordedOp } from '@shared/mutations/op-code-registry';
import { runMutationPipeline } from '@shared/mutations/pipeline';
import { dumpDb, type Dump, type DumpOptions } from '@shared/mutations/fuzz/harness';
import { randomUUID } from 'node:crypto';
import { createHeadlessDatabase, headlessMigrationRunner } from '../src/platform/database.js';
import { setHeadlessRuntime } from '../src/platform/global.js';
import { HeadlessHttp } from '../src/platform/http.js';
import { servicesFor } from '../src/platform/services.js';
import { installLocalStorageShim } from '../src/platform/storage.js';
import { buildWebSocketUrl, installWebSocketShim } from '../src/platform/websocket.js';

export interface PeerOpts {
  url: string;
  /** Origin header sent on HTTP and the WS upgrade (must be in WEBSOCKET_ALLOWED_ORIGINS). */
  origin: string;
  user: string;
  password: string;
  spaceId: string;
  spaceKey: Uint8Array;
  /** The space key is unwrapped from the server copy with this, then checked against `spaceKey`. */
  masterPassword: string;
}

const CONTINUOUS_RULE_BATCH_SIZE = 500;

/**
 * A second client WITH uploads: the upstream RuntimeCoordinator as the web app wires it (master password,
 * KeyVault unwrapping the server's encrypted_space_key, uploads on, continuous rules), over the headless
 * platform pieces (sql.js adapter + servicesFor, ws shim with Origin). The op registry reads the
 * module-global runtime, so ONE Peer per process: the headless under test runs in its own process.
 */
export class Peer {
  private constructor(
    private readonly coordinator: RuntimeCoordinator,
    private readonly opts: PeerOpts,
  ) {}

  static async start(opts: PeerOpts): Promise<Peer> {
    if (typeof (globalThis as { localStorage?: unknown }).localStorage === 'undefined') installLocalStorageShim();
    installWebSocketShim({
      origin: opts.origin,
      readOnly: false,
      onOpen() {},
      onUpgradeStatus() {},
      onCloseReason() {},
      onFrameOut: () => 'send',
      onFrameIn() {},
    });
    let token: string | null = null;
    const http = new HeadlessHttp({ baseUrl: opts.url, origin: opts.origin, getToken: () => token });
    token = (await http.login(opts.user, opts.password)).token;
    const clientSession = randomUUID();

    let currentDb: object | undefined;
    const services = (): Services => servicesFor(currentDb!);

    const deps: RuntimeCoordinatorDeps = {
      queueStorage: new InMemoryQueueStorage(),
      allowUpload: () => true,
      getToken: async () => token,
      checkApiHealth: () => http.checkApiHealth(),
      uploadBlob: (spaceId, data, version, keyVersion, mutationVersion, outOfBand) =>
        uploadBlob(opts, () => token, spaceId, data, version, keyVersion, mutationVersion, outOfBand),
      downloadBlob: (spaceId) => http.downloadBlob(spaceId),
      hasLocalDatabase: async () => false,
      getDatabaseState: (spaceId) => http.getDatabaseState(spaceId),
      getProfile: () => http.getProfile() as Promise<{ primary_space_id?: string } | null>,
      listSpaces: () => http.listSpaces() as Promise<SpaceSummary[]>,
      uploadEncryptedKey: async () => {
        throw new Error('bench peer: the space key must already be on the server (createSpace uploads it)');
      },
      createDatabase: async (data) => {
        const db = await createHeadlessDatabase(data);
        if (currentDb === undefined) setHeadlessRuntime({ services: () => servicesFor(currentDb ?? db), mutationsRouter: () => null });
        currentDb = db;
        return db;
      },
      migrationRunner: headlessMigrationRunner,
      executeOp: (op, payload, context) => executeMutationOp(op, payload, context),
      getUndoSpec: (op) => getUndoSpec(op),
      getInvalidatesForOp: (op) => getInvalidatesForOp(op),
      getInvalidatesForCall: (op, args) => getInvalidatesForOp(op, args),
      // as AppRuntime: the device-local audit log (mutation_history)
      recordHistory: (entry) => {
        try {
          services().mutationHistory.record({
            budgetId: entry.budgetId ?? 0,
            spaceId: entry.spaceId ?? '',
            mutationId: entry.mutationId,
            userId: entry.userId ?? null,
            op: entry.op,
            payload: entry.payload,
            origin: entry.origin,
            undoOps: entry.undoOps ?? null,
            redoOps: entry.redoOps ?? null,
          });
        } catch { /* as the app: history never fails a mutation */ }
      },
      // shortcut: AppRuntime also resolves the budget from the touched entity; the bench's ops carry budgetId
      // or the space has one budget. Upgrade if a scenario writes entity-only ops in a multi-budget space.
      resolveHistoryBudgetId: (c) => {
        if (isUnrecordedOp(c.op)) return null;
        const b = (c.payload as { budgetId?: unknown })?.budgetId;
        if (typeof b === 'number') return b;
        return (services().budgets.getAllBudgets(c.spaceId)[0]?.ID as number | undefined) ?? null;
      },
      syncTransportPolicy: {
        getWebSocketUrl: (spaceId, t) => buildWebSocketUrl(opts.url, spaceId, t ?? '', clientSession),
      },
    };
    const coordinator = new RuntimeCoordinator(deps);
    const self = new Peer(coordinator, opts);
    try {
      await coordinator.init({ masterPassword: opts.masterPassword });
      const key = await coordinator.requireSpaceKey(opts.spaceId);
      if (Buffer.compare(Buffer.from(key), Buffer.from(opts.spaceKey)) !== 0) {
        throw new Error('bench peer: the server copy of the space key does not unwrap to spaceKey');
      }
      await self.waitSynced();
      return self;
    } catch (e) {
      await self.stop();
      throw e;
    }
  }

  get db(): NodeSqlJsAdapter {
    const db = this.coordinator.getDatabase();
    if (!db) throw new Error('bench peer: no database');
    return db as unknown as NodeSqlJsAdapter;
  }

  services(): Services {
    return servicesFor(this.db);
  }

  /** A local op as the web app runs it: prepare once, execute (undo, history, sync), continuous rules. */
  async write(op: string, args: Record<string, unknown>): Promise<unknown> {
    const spec: MutationSpec = { op, payload: args };
    const r = await this.pipeline(spec);
    return r.result;
  }

  private pipeline(spec: MutationSpec) {
    return runMutationPipeline(spec, {
      coordinator: this.coordinator,
      services: () => this.services(),
      runContinuousRules: true,
      runRules: (budgetId, ids) => this.runRules(budgetId, ids),
    });
  }

  /** AppRuntime.runContinuousRules without analytics/undo grouping: one rules.execute per rule per batch. */
  private async runRules(budgetId: number, transactionIds: number[]): Promise<void> {
    const rules = this.services()
      .rules.listRules(budgetId)
      .filter((r) => r.enabled && r.mode === 'continuous')
      .sort((a, b) => a.runOrder - b.runOrder || a.id - b.id);
    for (const rule of rules) {
      for (let i = 0; i < transactionIds.length; i += CONTINUOUS_RULE_BATCH_SIZE) {
        const chunk = transactionIds.slice(i, i + CONTINUOUS_RULE_BATCH_SIZE);
        try {
          await this.pipeline({
            op: 'rules.execute',
            payload: { ruleId: rule.id, options: { trigger: 'continuous', transactionIds: chunk } },
            meta: { skipUndo: true },
          });
        } catch (error) {
          // as AppRuntime: the triggering op is already committed, a failing rule never fails it
          console.warn('[bench peer] continuous rule failed', { ruleId: rule.id, transactionIds: chunk, error });
        }
      }
    }
  }

  async uploadNow(): Promise<void> {
    await this.waitSynced();
    await this.coordinator.save();
  }

  /** The server relays it as `sync_state_changed` with `out_of_band: true`. */
  async uploadOutOfBand(): Promise<void> {
    await this.coordinator.save({ outOfBand: true });
  }

  dump(options: DumpOptions): Dump {
    return dumpDb(this.db, options);
  }

  /** The same core calls as the headless GET /v1/months/{m}, for the last n months (oldest first). */
  async months(n: number, budgetId?: number): Promise<unknown[]> {
    const s = this.services();
    const b = budgetId ?? (s.budgets.getAllBudgets(this.opts.spaceId)[0]?.ID as number);
    const now = new Date();
    const out: unknown[] = [];
    for (let i = n - 1; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      out.push({ month, categories: s.monthlyBudgets.getMonthlyBudget(month, b), readyToAssign: s.monthlyBudgets.getReadyToAssignBreakdown(b, month) });
    }
    return out;
  }

  /** The mutation-log position applied locally. */
  cursor(): number | undefined {
    return this.coordinator.getSyncDiagnostics()?.cursor;
  }

  /** Outbox empty, initial catch-up settled, receive chain idle, socket up. */
  async waitSynced(timeoutMs = 30_000): Promise<void> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const d = this.coordinator.getSyncDiagnostics();
      if (d && d.connected && d.initialCatchUpSettled && d.pendingCount === 0 && d.receiveIdle && !d.catchUpInProgress) return;
      if (Date.now() > end) throw new Error(`bench peer: not synced within ${timeoutMs} ms: ${JSON.stringify(d)}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  async stop(): Promise<void> {
    this.coordinator.destroy();
  }
}

async function uploadBlob(
  opts: PeerOpts,
  token: () => string | null,
  spaceId: string,
  data: Uint8Array,
  version: number | undefined,
  keyVersion: number,
  mutationVersion?: number,
  outOfBand?: boolean,
): Promise<{ version: number }> {
  // headers as api-client.ts blobApi.uploadBlob
  const headers: Record<string, string> = {
    'Content-Type': 'application/octet-stream',
    Origin: opts.origin,
    Authorization: `Bearer ${token()}`,
    'X-Data-Format-Version': String(SNAPSHOT_DATA_FORMAT_VERSION),
    'X-Budgero-Protocol': String(SYNC_PROTOCOL_VERSION),
  };
  if (version !== undefined) headers['X-Database-Version'] = String(version);
  if (keyVersion !== undefined) headers['X-Encryption-Key-Version'] = String(keyVersion);
  if (mutationVersion !== undefined) headers['X-Mutation-Version'] = String(mutationVersion);
  if (outOfBand) headers['X-Out-Of-Band'] = '1';
  const res = await fetch(`${opts.url.replace(/\/+$/, '')}/database/blob?space_id=${encodeURIComponent(spaceId)}`, {
    method: 'POST',
    headers,
    body: data,
    signal: AbortSignal.timeout(30_000), // api-client uploadBinary default
  });
  const text = await res.text();
  if (!res.ok) {
    // database-sync reads `status` + a JSON `response` for 409 version conflicts
    throw Object.assign(new Error(`upload ${res.status}: ${text.slice(0, 200)}`), { status: res.status, response: text });
  }
  try {
    return JSON.parse(text) as { version: number };
  } catch {
    return {} as { version: number }; // as uploadBinary: a non-JSON 2xx body reads as {}
  }
}
