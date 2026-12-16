import { existsSync, readFileSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { Queue } from 'bullmq';
import { z } from 'zod';
import { createPrismaClient } from '../prisma/prisma.service.js';
import { configureOperator, OperatorModule, operatorOrigin } from '../tenants/operator.js';
import { QueueInvitationDispatcher, USER_INVITATION_QUEUE, type InvitationJob } from '../users/invitation/invitation.js';

if (process.env.NODE_ENV !== 'production' && existsSync('.env')) process.loadEnvFile('.env');
const path = process.env.OPERATOR_KEY_FILE;
const key = path && readFileSync(path, 'utf8').trim();
const database = z.url({ protocol: /^postgres(ql)?$/ }).safeParse(process.env.MIGRATION_DATABASE_URL);
const redis = z.url({ protocol: /^rediss?$/ }).safeParse(process.env.REDIS_URL);
if (!key || !/^[a-f0-9]{64}$/.test(key) || !database.success || !redis.success) {
  throw new Error('Check OPERATOR_KEY_FILE, MIGRATION_DATABASE_URL and REDIS_URL.');
}
const owner = createPrismaClient(database.data, { poolSize: 2 });
const queue = new Queue<InvitationJob>(USER_INVITATION_QUEUE, { connection: { url: redis.data, enableOfflineQueue: false } });
const app = await NestFactory.create(OperatorModule.register({ owner, invitations: new QueueInvitationDispatcher(queue), key }), { logger: false });
configureOperator(app);
try {
  await queue.waitUntilReady();
  await app.listen(4010, '127.0.0.1');
  console.log(`Open ${operatorOrigin}/operator in the local frontend. Press Ctrl+C to stop.`);
  await new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
} finally {
  await app.close();
  await queue.close();
  await owner.$disconnect();
}
