import type { PrismaPg } from '@prisma/adapter-pg';

type Adapter = Awaited<ReturnType<PrismaPg['connect']>>;
type Transaction = Awaited<ReturnType<Adapter['startTransaction']>>;

const SERIAL_METHODS = new Set(['queryRaw', 'executeRaw', 'commit', 'rollback', 'createSavepoint', 'rollbackToSavepoint', 'releaseSavepoint']);

/**
 * Sends each interactive transaction's statements to Postgres one at a time.
 *
 * Prisma's query interpreter loads the sibling relations and `_count` of one query with Promise.all.
 * Inside a transaction they all reach the same pg client, which pg only queues with a deprecation
 * warning ("client.query() when the client is already executing a query"), and pg 9 removes that
 * queue. Statements run in the order Prisma issues them, as pg's queue ran them. Queries outside a
 * transaction use separate pool connections and are not affected.
 */
export function serialTransactions(factory: PrismaPg): PrismaPg {
  return withOverrides(factory, {
    connect: async () => {
      const adapter = await factory.connect();
      return withOverrides(adapter, {
        startTransaction: async (...args: Parameters<Adapter['startTransaction']>) => serialize(await adapter.startTransaction(...args)),
      });
    },
  });
}

export function serialize(transaction: Transaction): Transaction {
  let tail: Promise<unknown> = Promise.resolve();
  return new Proxy(transaction, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== 'function') {
        return value;
      }
      const method = value as (...args: unknown[]) => Promise<unknown>;
      if (typeof property !== 'string' || !SERIAL_METHODS.has(property)) {
        return method.bind(target);
      }
      return (...args: unknown[]) => {
        const run = tail.then(() => method.apply(target, args));
        tail = run.catch(() => undefined);
        return run;
      };
    },
  });
}

/** A proxy of target with some members replaced; other methods stay bound to target (pg classes use private fields). */
function withOverrides<T extends object>(target: T, overrides: Partial<T>): T {
  return new Proxy(target, {
    get(object, property) {
      if (Object.hasOwn(overrides, property)) {
        return overrides[property as keyof T];
      }
      const value: unknown = Reflect.get(object, property, object);
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(object) : value;
    },
  });
}
