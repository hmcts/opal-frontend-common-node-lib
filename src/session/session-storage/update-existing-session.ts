import { context } from '@opentelemetry/api';
import { suppressTracing } from '@opentelemetry/core';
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

export function serializeSessionTouches(store: Store): void {
  if (!store.touch) return;

  // The file-store callback reports asynchronous I/O errors.
  const touch = store.touch.bind(store) as (
    id: string,
    data: SessionData,
    callback: (error?: NodeJS.ErrnoException) => void,
  ) => void;
  store.touch = (id, data, callback?: (error?: unknown) => void) => {
    void withSessionWrite(
      store,
      id,
      () =>
        new Promise<void>((resolve, reject) => {
          touch(id, data, (error) => (error && error.code !== 'ENOENT' ? reject(error) : resolve()));
        }),
    ).then(
      () => callback?.(),
      (error) => callback?.(error),
    );
  };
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
    for (let attempt = 0; attempt < 3; attempt++) {
      const raw = await store.client.get(key);
      if (raw === null) return false;
      const updated = update(await store.serializer.parse(raw));
      if (!updated) return false;

      // EVAL arguments contain the previous and renewed MSAL caches.
      const result = await context.with(suppressTracing(context.active()), () =>
        store.client.eval(replaceExistingSession, {
          keys: [key],
          arguments: [raw, store.serializer.stringify(updated)],
        }),
      );
      if (result !== -1) return result === 1;
    }
    throw new Error('Session changed repeatedly during conditional update');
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
