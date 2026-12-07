import { Inject, Injectable, Logger } from '@nestjs/common';
import { type AuthContext, type RequestMeta } from '../auth/auth-context.js';
import { Clock } from '../common/clock.js';
import { DomainError, PROBLEM_TYPE_PREFIX, RequestValidationError } from '../common/problems.js';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Access } from '../rbac/access.js';
import { OfflineSyncItemTooOldError } from './attendance.errors.js';
import type { OfflineSyncDto, OfflineSyncItemDto, OfflineSyncItemResult, OfflineSyncResponse } from './offline-sync.dto.js';
import type { AttendanceDayResponse } from './punch.dto.js';
import { type PunchResult, PunchService } from './punch.service.js';

/**
 * Syncs a batch of queued punches (docs/API.md, "Offline queue contract"). Items run oldest first, one at a
 * time, through the ordinary punch pipeline; each gets its own result (a punch, a replay, or the Problem
 * Details of a refusal), so one bad item does not block the rest. A refused item is recorded, not thrown.
 */
@Injectable()
export class OfflineSyncService {
  private readonly logger = new Logger(OfflineSyncService.name);
  private readonly maxAgeMs: number;

  constructor(
    private readonly punches: PunchService,
    private readonly clock: Clock,
    @Inject(ENV) env: Env,
  ) {
    this.maxAgeMs = env.OFFLINE_PUNCH_MAX_AGE_MS;
  }

  async sync(ctx: AuthContext, access: Access, body: OfflineSyncDto, meta: RequestMeta): Promise<OfflineSyncResponse> {
    const now = this.clock.now();
    const requestId = meta.requestId;
    // Oldest first, so the check-in/out state machine sees the punches in the order they were captured.
    const items = [...body.items].sort((a, b) => new Date(a.capturedAt).getTime() - new Date(b.capturedAt).getTime());
    const results: OfflineSyncItemResult[] = [];
    for (const item of items) {
      results.push(await this.syncOne(ctx, access, item, now, requestId, meta));
    }
    return { results };
  }

  /** One queued item: refuse if it is too old, otherwise run it through the punch pipeline and record any refusal. */
  private async syncOne(
    ctx: AuthContext,
    access: Access,
    item: OfflineSyncItemDto,
    now: Date,
    requestId: string | undefined,
    meta: RequestMeta,
  ): Promise<OfflineSyncItemResult> {
    const capturedAt = new Date(item.capturedAt);
    const ageMs = now.getTime() - capturedAt.getTime();
    if (ageMs > this.maxAgeMs) {
      return { idempotencyKey: item.idempotencyKey, replayed: false, error: toProblem(new OfflineSyncItemTooOldError(this.maxAgeMs, item.capturedAt), requestId) };
    }
    try {
      const result: PunchResult = await this.punches.punch(ctx, access, {
        type: item.punch.type,
        lat: item.punch.lat,
        lng: item.punch.lng,
        accuracyM: item.punch.accuracyM,
        clientTime: item.capturedAt,
        idempotencyKey: item.idempotencyKey,
        deviceId: item.device?.deviceId,
        selfieKey: item.punch.selfieKey,
        offlineSync: true,
        device: item.device ? { deviceId: item.device.deviceId, sequence: item.device.sequence, signature: item.device.signature } : undefined,
      }, meta);
      return {
        idempotencyKey: item.idempotencyKey,
        replayed: result.replayed,
        punch: result.punch,
        day: result.day as AttendanceDayResponse,
      };
    } catch (error) {
      // Only the pipeline's own domain and validation refusals are expected; log anything else.
      if (!(error instanceof DomainError) && !(error instanceof RequestValidationError)) {
        this.logger.error('Offline sync item ' + item.idempotencyKey + ' failed: ' + (error as Error).message);
      }
      return { idempotencyKey: item.idempotencyKey, replayed: false, error: toProblem(error, requestId) };
    }
  }
}

/** An error the pipeline raised, as the inline Problem Details carried in one item's result. */
function toProblem(error: unknown, requestId?: string): OfflineSyncItemResult['error'] {
  const base = { requestId };
  if (error instanceof RequestValidationError) {
    return { type: PROBLEM_TYPE_PREFIX + error.code, title: error.title, status: error.status, detail: error.detail, errors: error.errors, ...base };
  }
  if (error instanceof DomainError) {
    return { ...error.extensions, type: PROBLEM_TYPE_PREFIX + error.code, title: error.title, status: error.status, detail: error.detail, ...base };
  }
  return { type: 'about:blank', title: 'Internal Server Error', status: 500, ...base };
}