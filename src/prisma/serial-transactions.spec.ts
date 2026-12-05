import type { PrismaPg } from '@prisma/adapter-pg';
import { describe, expect, it } from 'vitest';
import { serialTransactions } from './serial-transactions.js';

/** A transaction whose statements take a tick to answer, recording how many ran at once and in what order. */
class FakeTransaction {
  readonly options = { usePhantomQuery: false };
  readonly provider = 'postgres';
  readonly log: string[] = [];
  running = 0;
  maxRunning = 0;
  #secret = 'private fields need the real this';

  private async run(label: string, fail = false): Promise<string> {
    this.running += 1;
    this.maxRunning = Math.max(this.maxRunning, this.running);
    await new Promise((resolve) => setTimeout(resolve, 5));
    this.running -= 1;
    this.log.push(label);
    if (fail) {
      throw new Error(`${label} failed`);
    }
    return label;
  }

  queryRaw(query: { sql: string }) {
    return this.run(query.sql, query.sql === 'bad');
  }
  executeRaw(query: { sql: string }) {
    return this.run(query.sql);
  }
  commit() {
    return this.run('COMMIT');
  }
  rollback() {
    return this.run('ROLLBACK');
  }
  secret() {
    return this.#secret;
  }
}

async function open() {
  const transaction = new FakeTransaction();
  const adapter = { provider: 'postgres', adapterName: '@prisma/adapter-pg', startTransaction: () => Promise.resolve(transaction), dispose: () => Promise.resolve() };
  const factory = { provider: 'postgres', adapterName: '@prisma/adapter-pg', connect: () => Promise.resolve(adapter) } as unknown as PrismaPg;
  const connected = await serialTransactions(factory).connect();
  const serial = (await connected.startTransaction()) as unknown as FakeTransaction;
  return { serial, transaction, connected };
}

describe('serialTransactions', () => {
  it('runs concurrent statements of one transaction one at a time, in the order issued', async () => {
    const { serial, transaction } = await open();
    const results = await Promise.all([serial.queryRaw({ sql: 'a' }), serial.queryRaw({ sql: 'b' }), serial.executeRaw({ sql: 'c' }), serial.queryRaw({ sql: 'd' })]);
    expect(results).toEqual(['a', 'b', 'c', 'd']);
    expect(transaction.maxRunning).toBe(1);
    expect(transaction.log).toEqual(['a', 'b', 'c', 'd']);
  });

  it('keeps going after a failed statement, and commits after the statements before it', async () => {
    const { serial, transaction } = await open();
    const outcomes = await Promise.allSettled([serial.queryRaw({ sql: 'bad' }), serial.queryRaw({ sql: 'next' }), serial.commit()]);
    expect(outcomes.map((o) => o.status)).toEqual(['rejected', 'fulfilled', 'fulfilled']);
    expect(transaction.log).toEqual(['bad', 'next', 'COMMIT']);
    expect(transaction.maxRunning).toBe(1);
  });

  it('passes other members through, bound to the real object', async () => {
    const { serial, connected } = await open();
    expect(serial.options).toEqual({ usePhantomQuery: false });
    expect(serial.secret()).toBe('private fields need the real this');
    expect(connected.adapterName).toBe('@prisma/adapter-pg');
  });
});
