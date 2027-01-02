import { isCalendarDate } from '../../attendance/attendance-rules.js';
import { ShiftAssignmentsService } from '../../attendance/shift-assignments.service.js';
import { ScopeService } from '../../rbac/scope.service.js';
import { Injectable } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { AuthContext, RequestMeta } from '../../auth/auth-context.js';
import { writeAudit } from '../../audit/audit.repository.js';
import { Clock } from '../../common/clock.js';
import { RequestValidationError } from '../../common/problems.js';
import { PrismaService, type TenantTransaction } from '../../prisma/prisma.service.js';
import type { Access } from '../../rbac/access.js';
import { NotFoundError } from '../../rbac/rbac.errors.js';
import { cleanEmail, cleanEmployeeCode, cleanLocale, cleanPersonName, cleanPhone, cleanTimezone, type FieldResult } from '../user-fields.js';
import { type DraftField, type UserDraft, UserWriter } from '../user-writer.js';
import type { ImportApplyResponse, ImportDryRunResponse, ImportPlanRowResponse, ImportRowErrorResponse } from '../users.dto.js';
import { ImportPlanError } from '../users.errors.js';
import { type PersonRef, UsersRepository } from '../users.repository.js';
import { UsersService } from '../users.service.js';
import { CsvFormatError, decodeUtf8, parseCsv, toCsv } from './csv.js';

/** The template's header row. The header must match it exactly, in this order. */
export const IMPORT_COLUMNS = ['email', 'name', 'employeeCode', 'phone', 'site', 'department', 'team', 'manager', 'locale', 'timezone', 'shift', 'effectiveFrom'] as const;
export type ImportColumn = (typeof IMPORT_COLUMNS)[number];

export const IMPORT_MAX_BYTES = 2 * 1024 * 1024;
export const IMPORT_MAX_ROWS = 1000;
/** A dry run's plan can be applied for this long (docs/DECISIONS.md). */
export const IMPORT_PLAN_TTL_MINUTES = 30;
/** A full 1000-row import does a few batched queries per step; this leaves room on a slow database. */
const IMPORT_TRANSACTION_TIMEOUT_MS = 60_000;

/** Browsers and spreadsheet apps label CSV files in all of these ways. The content is checked regardless. */
const CSV_MIME_TYPES = new Set(['text/csv', 'application/csv', 'text/plain', 'application/vnd.ms-excel']);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const COLUMN_OF: Record<DraftField, ImportColumn> = {
  email: 'email',
  employeeCode: 'employeeCode',
  phone: 'phone',
  siteId: 'site',
  departmentId: 'department',
  teamId: 'team',
  managerId: 'manager',
};

export interface UploadedCsv {
  buffer: Buffer;
  size: number;
  mimetype: string;
  originalname: string;
}

interface ImportRow {
  line: number;
  width: number;
  raw: string[];
  cells: Record<ImportColumn, string>;
}

interface ParsedImport {
  sha256: string;
  rows: ImportRow[];
}

interface Validated {
  errors: ImportRowErrorResponse[];
  assignments: { userId: string; shiftId: string; effectiveFrom: string }[];
  drafts: UserDraft[];
  plan: ImportPlanRowResponse[];
}

type Ref = { id: string; name: string };

function fileError(message: string): RequestValidationError {
  return new RequestValidationError([{ field: 'file', messages: [message] }]);
}

/** File-level checks: present, CSV, UTF-8, well-formed, the exact header, and 1 to 1000 rows. */
export function parseImportFile(file: UploadedCsv | undefined): ParsedImport {
  if (!file) {
    throw fileError('Upload a CSV file in the file field.');
  }
  if (!CSV_MIME_TYPES.has(file.mimetype.split(';')[0].trim().toLowerCase())) {
    throw fileError('Upload a CSV file (text/csv).');
  }
  let text: string;
  try {
    text = decodeUtf8(file.buffer);
  } catch {
    throw fileError('Save the file as UTF-8 CSV, then upload it again.');
  }
  let records;
  try {
    records = parseCsv(text);
  } catch (error) {
    if (error instanceof CsvFormatError) {
      throw fileError(`Line ${error.line}: ${error.message}`);
    }
    throw error;
  }
  const [header, ...data] = records;
  const width = header?.cells.length;
  if (!header || ![10, IMPORT_COLUMNS.length].includes(width) || header.cells.some((cell, i) => cell.trim() !== IMPORT_COLUMNS[i])) {
    throw fileError(`The first row must be exactly: ${IMPORT_COLUMNS.join(',')}. Download the template to start.`);
  }
  if (data.length === 0) {
    throw fileError('Add at least one person below the header row.');
  }
  if (data.length > IMPORT_MAX_ROWS) {
    throw fileError(`Split the file: at most ${IMPORT_MAX_ROWS} people per import. This file has ${data.length}.`);
  }
  return {
    sha256: createHash('sha256').update(file.buffer).digest('hex'),
    rows: data.map((record) => ({
      line: record.line,
      width,
      raw: record.cells,
      cells: Object.fromEntries(IMPORT_COLUMNS.map((column, i) => [column, (record.cells[i] ?? '').trim()])) as Record<ImportColumn, string>,
    })),
  };
}

/** Finds live units by id or by name (any case). A name that two units share is ambiguous and rejected. */
class UnitIndex {
  private readonly byName = new Map<string, Ref[]>();
  private readonly byId = new Map<string, Ref>();

  constructor(
    units: Ref[],
    private readonly label: string,
  ) {
    for (const unit of units) {
      this.byId.set(unit.id, unit);
      const key = unit.name.toLowerCase();
      this.byName.set(key, [...(this.byName.get(key) ?? []), unit]);
    }
  }

  resolve(value: string): FieldResult<Ref | null> {
    if (value === '') {
      return { ok: true, value: null };
    }
    if (UUID.test(value)) {
      const unit = this.byId.get(value.toLowerCase());
      return unit ? { ok: true, value: unit } : { ok: false, message: `No active ${this.label} has this id.` };
    }
    const matches = this.byName.get(value.toLowerCase()) ?? [];
    if (matches.length === 1) {
      return { ok: true, value: matches[0] };
    }
    return matches.length === 0
      ? { ok: false, message: `No active ${this.label} has this name.` }
      : { ok: false, message: `${matches.length} active ${this.label}s have this name. Use the ${this.label} id instead.` };
  }
}

/** Finds a manager by email, then employee code, then name (any case). Ambiguous codes and names are rejected. */
function resolvePerson(value: string, people: readonly PersonRef[]): FieldResult<Ref | null> {
  if (value === '') {
    return { ok: true, value: null };
  }
  const key = value.toLowerCase();
  const pick = (matches: PersonRef[], what: string): FieldResult<Ref | null> | null => {
    if (matches.length === 1) return { ok: true, value: { id: matches[0].id, name: matches[0].name } };
    if (matches.length > 1) return { ok: false, message: `${matches.length} people have this ${what}. Use their email instead.` };
    return null;
  };
  if (key.includes('@')) {
    return pick(people.filter((p) => p.email === key), 'email') ?? { ok: false, message: 'No user has this email.' };
  }
  return (
    pick(people.filter((p) => p.employeeCode?.toLowerCase() === key), 'employee code') ??
    pick(people.filter((p) => p.name.toLowerCase() === key), 'name') ?? { ok: false, message: 'No user has this email, employee code, or name.' }
  );
}

/**
 * CSV import of users (PROJECT_SPEC.md Section 14, deliverable 7). The dry run validates the file and stores
 * a plan (the file's SHA-256, never its rows). Apply takes the same file and the plan id, checks the hash,
 * validates again inside its transaction, and creates every user or none. Invitations go out after commit.
 */
@Injectable()
export class UserImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly repo: UsersRepository,
    private readonly shifts: ShiftAssignmentsService,
    private readonly scope: ScopeService,
    private readonly writer: UserWriter,
    private readonly users: UsersService,
    private readonly clock: Clock,
  ) {}

  template(): string {
    return toCsv([IMPORT_COLUMNS]);
  }

  async dryRun(ctx: AuthContext, access: Access, file: UploadedCsv | undefined, meta: RequestMeta): Promise<ImportDryRunResponse> {
    const parsed = parseImportFile(file);
    return this.prisma.withTenant(
      ctx.tenantId,
      async (tx) => {
        await this.repo.clearExpiredImportHashes(tx, this.clock.now());
        const result = await this.validate(tx, access, parsed);
        let plan: { id: string; expiresAt: Date } | null = null;
        if (result.errors.length === 0) {
          plan = await this.repo.createImport(tx, {
            tenantId: ctx.tenantId,
            createdById: ctx.userId,
            fileSha256: parsed.sha256,
            rowCount: parsed.rows.length,
            errorCount: 0,
            expiresAt: new Date(this.clock.now().getTime() + IMPORT_PLAN_TTL_MINUTES * 60_000),
          });
          await writeAudit(tx, {
            tenantId: ctx.tenantId,
            actorType: 'USER',
            actorId: ctx.userId,
            action: 'user_import.validated',
            entityType: 'UserImport',
            entityId: plan.id,
            after: { rowCount: parsed.rows.length, expiresAt: plan.expiresAt.toISOString() },
            meta,
          });
        }
        return {
          planId: plan?.id ?? null,
          planExpiresAt: plan?.expiresAt.toISOString() ?? null,
          fileSha256: parsed.sha256,
          rowCount: parsed.rows.length,
          errors: result.errors,
          plan: result.errors.length === 0 ? result.plan : [],
        };
      },
      { timeout: IMPORT_TRANSACTION_TIMEOUT_MS },
    );
  }

  async apply(ctx: AuthContext, access: Access, file: UploadedCsv | undefined, planId: string, meta: RequestMeta): Promise<ImportApplyResponse> {
    const parsed = parseImportFile(file);
    const userIds = await this.prisma.withTenant(
      ctx.tenantId,
      async (tx) => {
        const now = this.clock.now();
        const plan = await this.repo.lockImport(tx, planId, ctx.userId);
        if (!plan) {
          throw new NotFoundError('Import plan');
        }
        if (plan.status === 'APPLIED') {
          throw new ImportPlanError('import-plan-used', 'This import was already applied', 'Run a new dry run to import more people.');
        }
        if (plan.expiresAt <= now || plan.fileSha256 === null) {
          throw new ImportPlanError('import-plan-expired', 'This import plan has expired', 'Run the dry run again, then apply its new plan.');
        }
        if (plan.fileSha256 !== parsed.sha256) {
          throw new ImportPlanError(
            'import-file-mismatch',
            'This is not the file that was checked',
            'Upload the exact file from the dry run, or run a dry run on this file.',
          );
        }
        const result = await this.validate(tx, access, parsed);
        if (result.errors.length > 0) {
          throw new ImportPlanError(
            'import-plan-stale',
            'The file no longer passes the checks',
            'Something changed since the dry run. Nobody was imported. Run the dry run again.',
            { rowErrors: result.errors },
          );
        }
        if (!(await this.repo.markImportApplied(tx, planId, now, result.drafts.length))) {
          throw new ImportPlanError('import-plan-used', 'This import was already applied', 'Run a new dry run to import more people.');
        }
        await this.repo.clearExpiredImportHashes(tx, now);
        await this.writer.insert(tx, ctx, result.drafts, { source: 'import', importId: planId }, meta);
        await this.shifts.assignProfiles(tx, ctx, access, meta, result.assignments);
        await writeAudit(tx, {
          tenantId: ctx.tenantId,
          actorType: 'USER',
          actorId: ctx.userId,
          action: 'user_import.applied',
          entityType: 'UserImport',
          entityId: planId,
          before: { status: 'VALIDATED' },
          after: { status: 'APPLIED', rowCount: parsed.rows.length, createdCount: result.drafts.length },
          meta,
        });
        return result.drafts.map((draft) => draft.id);
      },
      { timeout: IMPORT_TRANSACTION_TIMEOUT_MS },
    );
    await this.users.sendInvitations(ctx.tenantId, userIds);
    return { planId, createdCount: userIds.length, userIds };
  }

  /** The rows with errors, as they were uploaded, with a row number and the errors. Formula cells are neutralized. */
  async errorReport(ctx: AuthContext, access: Access, file: UploadedCsv | undefined): Promise<string> {
    const parsed = parseImportFile(file);
    const result = await this.prisma.withTenant(ctx.tenantId, (tx) => this.validate(tx, access, parsed), {
      timeout: IMPORT_TRANSACTION_TIMEOUT_MS,
    });
    const byRow = new Map<number, string[]>();
    for (const error of result.errors) {
      byRow.set(error.row, [...(byRow.get(error.row) ?? []), `${error.column}: ${error.message}`]);
    }
    const rows = parsed.rows
      .filter((row) => byRow.has(row.line))
      .map((row) => [String(row.line), ...IMPORT_COLUMNS.map((_, i) => row.raw[i] ?? ''), byRow.get(row.line)!.join(' ')]);
    return toCsv([['row', ...IMPORT_COLUMNS, 'errors'], ...rows]);
  }

  private async validate(tx: TenantTransaction, access: Access, parsed: ParsedImport): Promise<Validated> {
    const errors: ImportRowErrorResponse[] = [];
    const add = (row: number, column: string, message: string) => errors.push({ row, column, message });

    const canAssign = access.has('attendance:configure');
    const shifts = new UnitIndex(canAssign && parsed.rows.some(row => row.cells.shift)
      ? await this.repo.liveShifts(tx) : [], 'shift');
    const sites = new UnitIndex(await this.repo.liveSites(tx), 'site');
    const departments = new UnitIndex(await this.repo.liveDepartments(tx), 'department');
    const teams = new UnitIndex(await this.repo.liveTeams(tx), 'team');
    const managerValues = parsed.rows.map((row) => row.cells.manager.toLowerCase()).filter((value) => value !== '');
    const people = managerValues.length
      ? await this.repo.findPeople(tx, { emails: managerValues, codes: managerValues, names: managerValues })
      : [];

    const candidates: { line: number; draft: UserDraft; refs: Omit<ImportPlanRowResponse, 'row' | 'email' | 'name'> }[] = [];
    for (const row of parsed.rows) {
      const before = errors.length;
      if (row.raw.length !== row.width) {
        add(row.line, 'row', `Expected ${row.width} cells, found ${row.raw.length}. Quote cells that contain commas.`);
        continue;
      }
      const take = <T>(column: ImportColumn, result: FieldResult<T>): T => {
        if (!result.ok) {
          add(row.line, column, result.message);
          return undefined as T;
        }
        return result.value;
      };
      const { cells } = row;
      const email = take('email', cleanEmail(cells.email));
      const name = take('name', cleanPersonName(cells.name));
      const employeeCode = take('employeeCode', cleanEmployeeCode(cells.employeeCode));
      const phone = take('phone', cleanPhone(cells.phone));
      const site = take('site', sites.resolve(cells.site));
      const department = take('department', departments.resolve(cells.department));
      const team = take('team', teams.resolve(cells.team));
      const manager = take('manager', resolvePerson(cells.manager, people));
      const locale = take('locale', cleanLocale(cells.locale));
      const timezone = take('timezone', cleanTimezone(cells.timezone));
      const shift = canAssign ? take('shift', shifts.resolve(cells.shift)) : null;
      if (cells.shift && !canAssign) add(row.line, 'shift', 'You cannot assign shifts.');
      if (cells.shift && !isCalendarDate(cells.effectiveFrom)) add(row.line, 'effectiveFrom', 'Use a valid first work date (YYYY-MM-DD).');
      if (!cells.shift && cells.effectiveFrom) add(row.line, 'shift', 'Choose a shift for this first work date.');
      if (shift && errors.length === before) {
        const { placement } = await this.scope.resolvePlacement(tx, randomUUID(), {
          siteId: site?.id ?? null, departmentId: department?.id ?? null, teamId: team?.id ?? null,
        });
        if (!this.scope.placementInScope(access, 'attendance:configure', placement)) add(row.line, 'shift', 'You cannot assign shifts for this placement.');
      }
      if (errors.length > before) {
        continue;
      }
      candidates.push({
        line: row.line,
        draft: {
          id: randomUUID(),
          email,
          name,
          employeeCode,
          phone,
          locale,
          timezone,
          siteId: site?.id ?? null,
          departmentId: department?.id ?? null,
          teamId: team?.id ?? null,
          managerId: manager?.id ?? null,
        },
        refs: { site, department, team, manager, ...(shift ? { shift, effectiveFrom: cells.effectiveFrom } : {}) },
      });
    }

    for (const issue of await this.writer.check(tx, access, candidates.map((c) => c.draft))) {
      add(candidates[issue.index].line, COLUMN_OF[issue.field], issue.message);
    }
    errors.sort((a, b) => a.row - b.row || IMPORT_COLUMNS.indexOf(a.column as ImportColumn) - IMPORT_COLUMNS.indexOf(b.column as ImportColumn));
    return {
      errors,
      assignments: candidates.flatMap(({ draft, refs }) => refs.shift && refs.effectiveFrom
        ? [{ userId: draft.id, shiftId: refs.shift.id, effectiveFrom: refs.effectiveFrom }] : []),
      drafts: candidates.map((c) => c.draft),
      plan: candidates.map((c) => ({ row: c.line, email: c.draft.email, name: c.draft.name, ...c.refs })),
    };
  }
}
