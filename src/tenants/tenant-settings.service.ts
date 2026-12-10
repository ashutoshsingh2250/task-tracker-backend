import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { isIanaTimezone } from '../common/timezone.js';
import type { AuthContext, RequestMeta } from '../auth/auth-context.js';
import { resolveSessionPolicy, type SessionPolicy } from '../auth/session-policy.js';
import { Clock } from '../common/clock.js';
import type { Prisma } from '../generated/prisma/client.js';
import { PrismaService } from '../prisma/prisma.service.js';
import { writeAudit } from '../audit/audit.repository.js';
import { ENV, SECRETS } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';
import type { Access } from '../rbac/access.js';
import { ScopeService } from '../rbac/scope.service.js';
import { LOCALES } from '../users/user-fields.js';
import { getS3Presigner, type PresignedUpload } from '../tasks/s3-storage.js';
import { TenantLogoStorageUnavailableError, TenantSettingsTimezoneLockedError, TenantSettingsValidationError } from './tenant-settings.errors.js';

export const TENANT_LOGO_CONTENT_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;
export const TENANT_LOGO_MAX_BYTES = 2 * 1024 * 1024;
const ACCENT = /^#[0-9a-fA-F]{6}$/;

export interface TenantSettingsChange {
  timezone?: string;
  locale?: string;
  accent?: string | null;
  logoKey?: string | null;
  session?: Partial<SessionPolicy>;
}

export interface TenantSettingsView {
  id: string;
  name: string;
  slug: string;
  timezone: string;
  locale: string;
  branding: { accent: string | null; logoKey: string | null };
  passwordPolicy: { minLength: 12; maxLength: 128; disallowEmail: true };
  sessionPolicy: SessionPolicy;
}

@Injectable()
export class TenantSettingsService {
  private readonly presigner: { available: boolean; presignUpload: (key: string, contentType: string, sizeBytes: number) => Promise<PresignedUpload> };

  constructor(
    private readonly prisma: PrismaService,
    private readonly scope: ScopeService,
    private readonly clock: Clock,
    @Inject(ENV) env: Env,
    @Inject(SECRETS) secrets: Secrets,
  ) {
    this.presigner = getS3Presigner(env, secrets);
  }

  get(ctx: AuthContext, access: Access): Promise<TenantSettingsView> {
    this.scope.assertAtTenant(access, 'settings:write', 'Reading tenant administration settings');
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { id: true, name: true, slug: true, timezone: true, settings: true } });
      return view(tenant, objectOf(tenant.settings));
    });
  }

  update(ctx: AuthContext, access: Access, change: TenantSettingsChange, meta: RequestMeta): Promise<TenantSettingsView> {
    this.scope.assertAtTenant(access, 'settings:write', 'Changing tenant administration settings');
    validateChange(change);
    return this.prisma.withTenant(ctx.tenantId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM tenants WHERE id = ${ctx.tenantId}::uuid FOR NO KEY UPDATE`;
      const tenant = await tx.tenant.findUniqueOrThrow({ where: { id: ctx.tenantId }, select: { id: true, name: true, slug: true, timezone: true, settings: true } });
      if (change.timezone !== undefined && change.timezone !== tenant.timezone) {
        const punches = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM punches WHERE "tenantId" = ${ctx.tenantId}::uuid LIMIT 1`;
        if (punches.length > 0) throw new TenantSettingsTimezoneLockedError();
      }
      const beforeSettings = objectOf(tenant.settings);
      const nextSettings: Record<string, unknown> = { ...beforeSettings };
      if (change.locale !== undefined) nextSettings.locale = change.locale;
      const branding = objectOf(beforeSettings.branding);
      if (change.accent !== undefined) branding.accent = change.accent;
      if (change.logoKey !== undefined) {
        if (change.logoKey !== null && !isTenantLogoKey(change.logoKey, ctx.tenantId)) {
          throw new TenantSettingsValidationError('logoKey', 'Use a logo object key issued for this tenant.');
        }
        branding.logoKey = change.logoKey;
      }
      if (change.accent !== undefined || change.logoKey !== undefined) nextSettings.branding = branding;
      if (change.session !== undefined) nextSettings.session = { ...objectOf(beforeSettings.session), ...change.session };
      const timezone = change.timezone ?? tenant.timezone;
      const updated = await tx.tenant.update({ where: { id: ctx.tenantId }, data: { timezone, settings: nextSettings as Prisma.InputJsonObject }, select: { id: true, name: true, slug: true, timezone: true, settings: true } });
      await writeAudit(tx, {
        tenantId: ctx.tenantId,
        actorType: 'USER',
        actorId: ctx.userId,
        action: 'tenant.settings_updated',
        entityType: 'Tenant',
        entityId: ctx.tenantId,
        before: { timezone: tenant.timezone, locale: beforeSettings.locale as Prisma.InputJsonValue ?? 'en', branding: objectOf(beforeSettings.branding) as Prisma.InputJsonObject, session: resolveSessionPolicy(beforeSettings) as unknown as Prisma.InputJsonObject },
        after: { timezone, locale: nextSettings.locale as Prisma.InputJsonValue ?? 'en', branding: objectOf(nextSettings.branding) as Prisma.InputJsonObject, session: resolveSessionPolicy(nextSettings) as unknown as Prisma.InputJsonObject },
        meta,
      });
      return view(updated, objectOf(updated.settings));
    });
  }

  async createLogoUpload(ctx: AuthContext, access: Access, input: { contentType: string; sizeBytes: number }): Promise<{ key: string; uploadUrl: string; method: 'PUT'; headers: Record<string, string>; maxBytes: number; expiresAt: string }> {
    this.scope.assertAtTenant(access, 'settings:write', 'Uploading tenant branding');
    if (!(TENANT_LOGO_CONTENT_TYPES as readonly string[]).includes(input.contentType)) {
      throw new TenantSettingsValidationError('contentType', 'Use PNG, JPEG, or WebP.');
    }
    if (!Number.isInteger(input.sizeBytes) || input.sizeBytes < 1 || input.sizeBytes > TENANT_LOGO_MAX_BYTES) {
      throw new TenantSettingsValidationError('sizeBytes', `Use a file from 1 to ${TENANT_LOGO_MAX_BYTES} bytes.`);
    }
    if (!this.presigner.available) throw new TenantLogoStorageUnavailableError();
    const key = tenantLogoKey(ctx.tenantId, randomUUID(), input.contentType);
    const upload = await this.presigner.presignUpload(key, input.contentType, input.sizeBytes);
    return { key: upload.objectKey, uploadUrl: upload.uploadUrl, method: 'PUT', headers: { 'Content-Type': input.contentType, 'Content-Length': String(input.sizeBytes) }, maxBytes: TENANT_LOGO_MAX_BYTES, expiresAt: new Date(this.clock.now().getTime() + 5 * 60_000).toISOString() };
  }
}

export { TenantSettingsValidationError } from './tenant-settings.errors.js';

export function tenantLogoKey(tenantId: string, id: string, contentType: string): string {
  const extension = contentType === 'image/png' ? 'png' : contentType === 'image/jpeg' ? 'jpg' : 'webp';
  return `tenants/${tenantId}/branding/${id}.${extension}`;
}

export function isTenantLogoKey(key: string, tenantId: string): boolean {
  return new RegExp(`^tenants/${tenantId}/branding/[0-9a-f-]{36}\\.(png|jpg|webp)$`, 'i').test(key);
}

function validateChange(change: TenantSettingsChange): void {
  if (!Object.keys(change).length) throw new TenantSettingsValidationError('body', 'Provide at least one setting.');
  if (change.timezone !== undefined && !isIanaTimezone(change.timezone)) throw new TenantSettingsValidationError('timezone', 'Use an IANA timezone.');
  if (change.locale !== undefined && !(LOCALES as readonly string[]).includes(change.locale)) throw new TenantSettingsValidationError('locale', 'Use en or hi.');
  if (change.accent !== undefined && change.accent !== null && !ACCENT.test(change.accent)) throw new TenantSettingsValidationError('accent', 'Use a six-digit hexadecimal color.');
  if (change.logoKey !== undefined && change.logoKey !== null && typeof change.logoKey !== 'string') throw new TenantSettingsValidationError('logoKey', 'Use a tenant logo key or null.');
  const session = change.session;
  if (session !== undefined) {
    if (!session || typeof session !== 'object' || Array.isArray(session) || !Object.keys(session).length) throw new TenantSettingsValidationError('session', 'Provide at least one session setting.');
    const bounds = { idleMinutes: [5, 1440], absoluteHours: [1, 720], maxConcurrent: [1, 50] } as const;
    for (const key of Object.keys(session) as (keyof SessionPolicy)[]) {
      const value = session[key];
      const [min, max] = bounds[key];
      if (!Number.isInteger(value) || value! < min || value! > max) throw new TenantSettingsValidationError(`session.${key}`, `Use an integer from ${min} to ${max}.`);
    }
  }
}

function objectOf(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function view(tenant: { id: string; name: string; slug: string; timezone: string; settings: unknown }, settings: Record<string, unknown>): TenantSettingsView {
  const branding = objectOf(settings.branding);
  const locale = typeof settings.locale === 'string' && (LOCALES as readonly string[]).includes(settings.locale) ? settings.locale : 'en';
  return {
    id: tenant.id,
    name: tenant.name,
    slug: tenant.slug,
    timezone: tenant.timezone,
    locale,
    branding: { accent: typeof branding.accent === 'string' ? branding.accent : null, logoKey: typeof branding.logoKey === 'string' ? branding.logoKey : null },
    passwordPolicy: { minLength: 12, maxLength: 128, disallowEmail: true },
    sessionPolicy: resolveSessionPolicy(settings),
  };
}
