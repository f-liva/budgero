// Bench «vivo» per la checklist M2 dell'app Android: server + spazio + headless in scrittura, lasciati su finché
// non compare il file di stop. Non è un test: HEADLESS_STANDALONE=1 lo accende, e resta su per ore.
import { writeFile, stat } from 'node:fs/promises';
import { describe, it } from 'vitest';
import { createSpace, startServer } from '../bench/index.js';
import { installFetchBaseUrl } from '../src/platform/http.js';
import { benchDir, startHeadless, waitLive, sleep } from './bench.helpers.js';

const OUT = process.env.HEADLESS_STANDALONE_OUT ?? '/tmp/budgero-bench.json';
const STOP = OUT + '.stop';
const PORT = Number(process.env.HEADLESS_STANDALONE_PORT ?? 8790);

describe.skipIf(!process.env.HEADLESS_STANDALONE)('bench standalone', () => {
  it('resta su finché non compare il file di stop', async () => {
    const server = await startServer();
    installFetchBaseUrl(server.url);
    const space = await createSpace(server.url, { budgetName: 'Bench M2' });
    // accounts.create risponde {ID}, categoryGroups/categories.create {id}: si prende quello che c'è.
    const w = async (op: string, args: Record<string, unknown>): Promise<number> => {
      const r = (await space.peer.write(op, { budgetId: space.budgetId, ...args })) as number | { ID?: number; id?: number };
      const id = typeof r === 'number' ? r : r.ID ?? r.id; if (typeof id !== 'number') throw new Error(`${op} → ${JSON.stringify(r)}`); return id;
    };
    const acct = (name: string, onBudget: boolean) => w('accounts.create', { name, type: 'checking', currency: 'EUR', onBudget, balance: 100000 });
    const onBudget = await acct('Bench conto', true);
    const onBudget2 = await acct('Bench Satispay', true);
    const offBudget = await acct('Bench mutuo', false);
    const group = await w('categoryGroups.create', { name: 'Bench gruppo' });
    const cat = await w('categories.create', { parentId: group, name: 'Bench spesa' });
    const cat2 = await w('categories.create', { parentId: group, name: 'Bench hosting' });
    const dir = await benchDir('standalone');
    const h = await startHeadless(space, server.url, { dir, config: { readOnly: false, allowDestructive: true, port: PORT } });
    await waitLive(h);
    const info = { url: `http://127.0.0.1:${PORT}`, serverUrl: server.url, dir, spaceId: space.spaceId, budgetId: space.budgetId,
      user: space.user, accounts: { onBudget, onBudget2, offBudget }, categories: { cat, cat2 }, group, started: new Date().toISOString() };
    await writeFile(OUT, JSON.stringify(info, null, 2));
    console.log('BENCH UP ' + JSON.stringify(info));
    for (;;) {
      await sleep(2000);
      try { await stat(STOP); break; } catch { /* non ancora */ }
    }
    await h.stop();
    await server.stop();
  }, 12 * 60 * 60 * 1000);
});
