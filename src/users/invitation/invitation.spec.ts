import type { Queue } from 'bullmq';
import { describe, expect, it, vi } from 'vitest';
import { INVITATION_BULK_SIZE, type InvitationJob, QueueInvitationDispatcher } from './invitation.js';

function fakeQueue(failOnCall?: number) {
  let calls = 0;
  const addBulk = vi.fn((jobs: { name: string; data: unknown }[]) => {
    calls++;
    return calls === failOnCall ? Promise.reject(new Error('Redis down')) : Promise.resolve(jobs);
  });
  return { queue: { addBulk } as unknown as Queue<InvitationJob>, addBulk };
}

const jobs = (count: number): InvitationJob[] =>
  Array.from({ length: count }, (_, i) => ({ tenantId: 'tenant-1', userId: `user-${i}` }));

describe('QueueInvitationDispatcher.dispatchMany', () => {
  it('queues a 1000-row import in bulk chunks, with ids only in each job', async () => {
    const { queue, addBulk } = fakeQueue();
    const failed = await new QueueInvitationDispatcher(queue).dispatchMany(jobs(1000));

    expect(failed).toEqual([]);
    expect(addBulk).toHaveBeenCalledTimes(1000 / INVITATION_BULK_SIZE);
    const queued = addBulk.mock.calls.flatMap(([chunk]) => chunk);
    expect(queued).toHaveLength(1000);
    expect(addBulk.mock.calls.every(([chunk]) => chunk.length <= INVITATION_BULK_SIZE)).toBe(true);
    expect(queued.every((job) => job.name === 'invite' && Object.keys(job.data as object).sort().join() === 'tenantId,userId')).toBe(true);
  });

  it('drops extra fields a caller passes, so nothing but ids reaches Redis', async () => {
    const { queue, addBulk } = fakeQueue();
    await new QueueInvitationDispatcher(queue).dispatchMany([{ tenantId: 't', userId: 'u', email: 'x@example.test' } as InvitationJob]);
    expect(addBulk.mock.calls[0][0][0].data).toEqual({ tenantId: 't', userId: 'u' });
  });

  it('returns the jobs of a chunk that could not be queued, and still queues the rest', async () => {
    const { queue, addBulk } = fakeQueue(2);
    const all = jobs(250);
    const failed = await new QueueInvitationDispatcher(queue).dispatchMany(all);
    expect(addBulk).toHaveBeenCalledTimes(3);
    expect(failed).toEqual(all.slice(INVITATION_BULK_SIZE, 2 * INVITATION_BULK_SIZE));
  });
});
