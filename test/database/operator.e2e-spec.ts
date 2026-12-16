import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import { NestFactory } from '@nestjs/core';
import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { configureOperator, OperatorModule, operatorOrigin } from '../../src/tenants/operator.js';
import { ownerClient } from './helpers.js';

it('isolates operator access, limits the directory projection and reports post-commit invitation failure', async () => {
  const owner = ownerClient();
  const key = randomBytes(32).toString('hex');
  const dispatch = vi.fn().mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValue(undefined);
  const app = await NestFactory.create(OperatorModule.register({ owner, key, invitations: { dispatch, dispatchMany: vi.fn() } }), { logger: false });
  configureOperator(app);
  await app.init();
  try {
    const api = request(app.getHttpServer() as Server);
    const url = '/api/v1/operator/tenants';
    const headers = { Host: '127.0.0.1:4010', Origin: operatorOrigin, Authorization: `Bearer ${key}` };
    const input = { name: 'Operator test', slug: randomUUID(), timezone: 'UTC', adminName: 'Admin', adminEmail: 'admin@example.test' };
    await api.get(url).set({ ...headers, Authorization: '', Cookie: 'tt_session=tenant' }).expect(403);
    await api.post(url).set({ ...headers, Origin: 'https://example.test' }).send(input).expect(403);
    await api.post(url).set(headers).send({ ...input, tenantId: randomUUID() }).expect(400);
    const created = await api.post(url).set(headers).send(input).expect(201);
    expect(created.body).toMatchObject({ slug: input.slug, invitationQueued: false });
    await api.post(url).set(headers).send(input).expect(409);
    const second = await api.post(url).set(headers).send({ ...input, slug: randomUUID() }).expect(201);
    expect(second.body).toMatchObject({ invitationQueued: true });
    expect(dispatch).toHaveBeenCalledTimes(2);
    const directory = await api.get(url).set(headers).expect(200).expect('Cache-Control', 'no-store');
    expect(directory.body).toContainEqual({ slug: input.slug, name: input.name, timezone: input.timezone });
  } finally {
    await app.close();
    await owner.$disconnect();
  }
});
