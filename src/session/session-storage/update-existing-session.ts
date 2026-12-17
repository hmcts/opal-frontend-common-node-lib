import { RedisStore } from 'connect-redis';
import type { SessionData, Store } from 'express-session';

const pendingWrites = new WeakMap<Store, Map<string, Promise<unknown>>>();

// Serializes file-store updates with logout in this process. Redis uses an atomic conditional write below.
export async function withSessionWrite<T>(store: Store, id: string, action: () => Promise<T>): Promise<T> {
  let writes = pendingWrites.get(store);
  if (!writes) {
    writes = new Map();
    pendingWrites.set(store, writes);
  }
  const previous = writes.get(id) ?? Promise.resolve();
  const current = previous.then(action, action);
  writes.set(id, current);
  try {
    return await current;
  } finally {
    if (writes.get(id) === current) writes.delete(id);
  }
}

const replaceExistingSession = `
local current = redis.call('GET', KEYS[1])
if not current then return 0 end
if current ~= ARGV[1] then return -1 end
redis.call('SET', KEYS[1], ARGV[2], 'KEEPTTL')
return 1
`;

export default async function updateExistingSession(
  store: Store,
  id: string,
  update: (session: SessionData) => SessionData | undefined,
): Promise<boolean> {
  if (store instanceof RedisStore) {
    const key = store.prefix + id;
    const raw = await store.client.get(key);
    if (raw === null) return false;
    const updated = update(await store.serializer.parse(raw));
    if (!updated) return false;

    const result = await store.client.eval(replaceExistingSession, {
      keys: [key],
      arguments: [raw, store.serializer.stringify(updated)],
    });
    if (result === -1) throw new Error('Session changed during silent renewal');
    return result === 1;
  }

  return withSessionWrite(store, id, async () => {
    const current = await new Promise<SessionData | null | undefined>((resolve, reject) =>
      store.get(id, (error, data) => {
        if (error?.code === 'ENOENT') return resolve(null);
        return error ? reject(error) : resolve(data);
      }),
    );
    const updated = current && update(current);
    if (!updated) return false;
    await new Promise<void>((resolve, reject) =>
      store.set(id, updated, (error) => (error ? reject(error) : resolve())),
    );
    return true;
  });
}
