import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '../generated/prisma/client.js';
import { InvalidTenantIdError, runInTenant, type TenantTransaction } from './prisma.service.js';

const TENANT_ID = '6f1c2b0e-4d3a-4c1e-9b7a-2f8e5d6c4b3a';

function fakeClient() {
  const executeRaw = vi.fn().mockResolvedValue(1);
  const tx = { $executeRaw: executeRaw } as unknown as TenantTransaction;
  const transaction = vi.fn((fn: (tx: TenantTransaction) => Promise<unknown>) => fn(tx));
  const client = { $transaction: transaction } as unknown as PrismaClient;
  return { client, tx, executeRaw, transaction };
}

describe('runInTenant', () => {
  it('sets app.tenant_id transaction-locally, as a bound parameter, before running fn', async () => {
    const { client, tx, executeRaw } = fakeClient();
    const fn = vi.fn().mockResolvedValue('result');

    await expect(runInTenant(client, TENANT_ID, fn)).resolves.toBe('result');

    expect(executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = executeRaw.mock.calls[0] as [TemplateStringsArray, ...unknown[]];
    expect(strings.join('$1')).toBe("SELECT set_config('app.tenant_id', $1, true)");
    expect(values).toEqual([TENANT_ID]);
    expect(fn).toHaveBeenCalledWith(tx);
    expect(executeRaw.mock.invocationCallOrder[0]).toBeLessThan(fn.mock.invocationCallOrder[0]);
  });

  it.each(['', 'tenant-a', `${TENANT_ID}'; --`, TENANT_ID.slice(1)])(
    'rejects %j without opening a transaction',
    async (tenantId) => {
      const { client, transaction } = fakeClient();
      await expect(runInTenant(client, tenantId, vi.fn())).rejects.toBeInstanceOf(InvalidTenantIdError);
      expect(transaction).not.toHaveBeenCalled();
    },
  );
});
