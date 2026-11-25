import { describe, expect, it, vi } from 'vitest';
import { OfflineQueue } from './offline-queue';
import { InMemoryQueueStorage } from './storage';
import { RuntimeContextFactory } from '../coordinator/runtime-context-factory';

function mutation(id: string) {
  return {
    id,
    baseVersion: 0,
    op: 'x.y',
    args: { a: 1 },
    timestamp: new Date('2024-01-01T00:00:00Z'),
    spaceId: 's1',
  };
}

function deferred() {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('OfflineQueue persisting', () => {
  it('an entry is not sendable until storage.save resolves', async () => {
    const storage = new InMemoryQueueStorage();
    const gate = deferred();
    vi.spyOn(storage, 'save').mockReturnValue(gate.promise);
    const queue = new OfflineQueue('s1', storage);
    const addPromise = queue.add(mutation('m1'));
    await Promise.resolve(); // let add() pass ensureLoaded and push (save is pending)
    await queue.getQueue();
    expect(queue.getSendable()).toEqual([]);
    expect(await queue.getQueue()).toHaveLength(1);
    expect(await queue.getUnsent()).toEqual([]);
    expect(await queue.getStale(0)).toEqual([]);

    gate.resolve();
    await addPromise;
    expect(queue.getSendable()).toHaveLength(1);
    expect(await queue.getUnsent()).toHaveLength(1);
  });

  it('nothing behind a held entry is sendable (FIFO)', async () => {
    const storage = new InMemoryQueueStorage();
    const gate = deferred();
    vi.spyOn(storage, 'save').mockReturnValueOnce(gate.promise);
    const queue = new OfflineQueue('s1', storage);
    await queue.getQueue();

    const first = queue.add(mutation('m1'));
    await queue.add(mutation('m2'));
    expect(await queue.getQueue()).toHaveLength(2);
    expect(queue.getSendable()).toEqual([]);
    expect(await queue.getUnsent()).toEqual([]);

    gate.resolve();
    await first;
    expect(queue.getSendable().map((m) => m.id)).toEqual(['m1', 'm2']);
  });

  it('a rejected save keeps the id in persisting', async () => {
    const storage = new InMemoryQueueStorage();
    vi.spyOn(storage, 'save').mockRejectedValue(new Error('disk full'));
    const queue = new OfflineQueue('s1', storage);

    await expect(queue.add(mutation('m1'))).rejects.toThrow('disk full');
    expect(queue.getSendable()).toEqual([]);
    expect(await queue.getQueue()).toHaveLength(1);
  });

  it('coordinator passes deps.queueStorage to new OfflineQueue', async () => {
    const queueStorage = new InMemoryQueueStorage();
    const load = vi.spyOn(queueStorage, 'load');
    const factory = new RuntimeContextFactory({ queueStorage } as never);
    const ctx = factory.createOnlineContext({
      spaceId: 'space_1',
      generation: 1,
      db: {} as never,
      encryption: {} as never,
      passphrase: 'p',
      hydratedFromServer: true,
      localPersistenceCipher: {} as never,
      onRemoteMutation: vi.fn(async () => undefined),
      onSyncConnectionChange: vi.fn(),
    } as never);
    await ctx.offlineQueue.getQueue();
    expect(load).toHaveBeenCalledWith('space_1');
  });
});
