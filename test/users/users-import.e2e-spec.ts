import { createShiftViaApi } from '../support/attendance-fixtures.js';
import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrismaClient } from '../../src/generated/prisma/client.js';
import { runInTenant } from '../../src/prisma/prisma.service.js';
import { IMPORT_COLUMNS, IMPORT_MAX_ROWS, IMPORT_PLAN_TTL_MINUTES } from '../../src/users/import/user-import.service.js';
import { ownerClient } from '../database/helpers.js';
import { auditActions, auditText, seedTenant } from '../support/auth-fixtures.js';
import { problemType } from '../support/org-fixtures.js';
import { placeUser, seedOrg, seedSignedInUser, signIn } from '../support/rbac-fixtures.js';
import { apiGet, apiPost, apiPatch, bodyOf, createTestApp, problemOf, type TestApp } from '../support/test-app.js';
import { createUserViaApi, csvRow, csvText, roleAssignmentsOf, uploadCsv } from '../support/user-fixtures.js';

type Signed = Awaited<ReturnType<typeof seedSignedInUser>>;

interface DryRun {
  planId: string | null;
  planExpiresAt: string | null;
  fileSha256: string;
  rowCount: number;
  errors: { row: number; column: string; message: string }[];
  plan: { row: number; email: string; name: string; site: { id: string } | null; department: { id: string } | null; team: { id: string } | null; manager: { id: string } | null }[];
}

describe('User CSV import', () => {
  let t: TestApp;
  let owner: PrismaClient;
  let tenant: Awaited<ReturnType<typeof seedTenant>>;
  let org: Awaited<ReturnType<typeof seedOrg>>;
  let admin: Signed;
  let lead: Signed;

  const tag = () => randomUUID().slice(0, 8);
  const email = () => `import-${tag()}@example.test`;
  const dryRun = async (content: string | Buffer, cookie = admin.cookie) => {
    const response = await uploadCsv(t.server, '/users/import/dry-run', cookie, content);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    return bodyOf<DryRun>(response);
  };
  const apply = (content: string | Buffer, planId: string, cookie = admin.cookie) => uploadCsv(t.server, '/users/import/apply', cookie, content, { planId });
  const expectProblem = (response: { status: number; body: unknown }, status: number, code: string) => {
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    expect((response.body as { type: string }).type).toBe(problemType(code));
  };
  const fileError = async (content: string | Buffer, options: { contentType?: string } = {}) => {
    const response = await uploadCsv(t.server, '/users/import/dry-run', admin.cookie, content, options);
    expect(response.status, JSON.stringify(response.body)).toBe(400);
    const problem = problemOf(response);
    expect(problem.errors?.map((error) => error.field)).toEqual(['file']);
    return problem.errors![0].messages[0];
  };
  const usersWithEmails = (emails: string[]) =>
    runInTenant(owner, tenant.id, (tx) => tx.user.findMany({ where: { email: { in: emails } }, orderBy: { email: 'asc' } }));

  beforeAll(async () => {
    t = await createTestApp();
    owner = ownerClient();
    tenant = await seedTenant(owner);
    org = await seedOrg(owner, tenant.id);
    admin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    lead = await seedSignedInUser(owner, t.server, tenant);
    await runInTenant(owner, tenant.id, (tx) => tx.user.update({ where: { id: lead.user.id }, data: { employeeCode: `LEAD-${tag()}` } }));
  });

  afterAll(async () => {
    await t?.close();
    await owner?.$disconnect();
  });

  it('serves a template with the exact header, as UTF-8 CSV with a BOM', async () => {
    const response = await apiGet(t.server, '/users/import/template').set('Cookie', admin.cookie).buffer(true).expect(200);
    expect(response.headers['content-type']).toMatch(/^text\/csv/);
    expect(response.headers['content-disposition']).toMatch(/attachment; filename=".+\.csv"/);
    expect(response.text).toBe(`\uFEFF${IMPORT_COLUMNS.join(',')}\r\n`);
  });

  it('imports a shift atomically, reports it on People, and splits only future periods', async () => {
    const name = 'Day ' + tag();
    const id = await createShiftViaApi(t.server, admin.cookie, { name });
    const next = await createShiftViaApi(t.server, admin.cookie);
    const address = email();
    const content = csvText([csvRow({ email: address, name: 'Test Shift', shift: name, effectiveFrom: '2020-01-01' })]);
    const plan = await dryRun(content);
    expect(plan.errors).toEqual([]);
    expect(plan.plan[0]).toMatchObject({ shift: { id, name }, effectiveFrom: '2020-01-01' });
    expect((await apply(content, plan.planId!)).status).toBe(201);
    const [user] = await usersWithEmails([address]);
    const empty = await apiGet(t.server, '/users').query({ q: address, shift: 'unassigned' }).set('Cookie', admin.cookie).expect(200);
    expect(bodyOf<{ items: unknown[] }>(empty).items).toEqual([]);
    const list = await apiGet(t.server, '/users').query({ q: address, shift: id }).set('Cookie', admin.cookie).expect(200);
    expect(bodyOf<{ items: { currentShift: unknown }[] }>(list).items[0].currentShift).toMatchObject({ id, name, startMinute: 540, endMinute: 1080 });
    await apiPatch(t.server, '/users/' + user.id).set('Cookie', admin.cookie).send({ shiftId: next, effectiveFrom: '2030-02-01' }).expect(200);
    const rows = await runInTenant(owner, tenant.id, tx => tx.shiftAssignment.findMany({ where: { userId: user.id }, orderBy: { startDate: 'asc' } }));
    expect(rows.map(r => r.shiftId)).toEqual([id, next]);
    expect(rows[0].endDate?.toISOString().slice(0, 10)).toBe('2030-01-31');
    await apiPatch(t.server, '/users/' + user.id).set('Cookie', admin.cookie)
      .send({ name: 'Must roll back', shiftId: id, effectiveFrom: '2030-02-01' }).expect(409);
    expect((await usersWithEmails([address]))[0].name).toBe('Test Shift');
  });

  it('accepts legacy CSV and rejects invalid or foreign shift assignments', async () => {
    const legacy = csvText([csvRow({ email: email(), name: 'Legacy' }).slice(0, 10)], IMPORT_COLUMNS.slice(0, 10));
    expect((await dryRun(legacy)).errors).toEqual([]);
    const other = await seedTenant(owner);
    const foreign = await seedSignedInUser(owner, t.server, other, 'TENANT_ADMIN');
    const shiftId = await createShiftViaApi(t.server, foreign.cookie);
    const address = email();
    const bad = await dryRun(csvText([csvRow({ email: address, name: 'Bad', shift: shiftId, effectiveFrom: '2030-02-30' })]));
    expect(bad.errors.map(error => error.column)).toEqual(['shift', 'effectiveFrom']);
    await apiPost(t.server, '/users').set('Cookie', admin.cookie)
      .send({ name: 'Bad', email: address, shiftId, effectiveFrom: '2030-01-01' }).expect(400);
    expect(await usersWithEmails([address])).toEqual([]);
    const local = await createShiftViaApi(t.server, admin.cookie);
    const person = await createUserViaApi(t.server, admin.cookie, { shiftId: local, effectiveFrom: '2030-01-01' });
    expect(await runInTenant(owner, tenant.id, tx => tx.shiftAssignment.count({ where: { userId: person.id, shiftId: local } }))).toBe(1);
  });

  it('checks a file without creating anyone, then applies it: invited users with the Employee role, invitations, and audits', async () => {
    const leadCode = (await runInTenant(owner, tenant.id, (tx) => tx.user.findUniqueOrThrow({ where: { id: lead.user.id } }))).employeeCode!;
    const emails = [email(), email(), email()];
    const content =
      '\uFEFF' +
      csvText([
        csvRow({ email: emails[0].toUpperCase(), name: 'Import One', site: org.siteX.name.toUpperCase(), department: org.department.name, team: org.teamA.id, manager: lead.user.email }),
        csvRow({ email: emails[1], name: '"Two, Import"', phone: '+91 98765 00001', manager: leadCode, locale: 'hi', timezone: 'Asia/Kolkata' }),
        csvRow({ email: emails[2], name: 'Import Three', manager: lead.user.name }),
      ]);

    const checked = await dryRun(content);
    expect(checked.errors).toEqual([]);
    expect(checked.rowCount).toBe(3);
    expect(checked.fileSha256).toBe(createHash('sha256').update(Buffer.from(content, 'utf8')).digest('hex'));
    expect(checked.planId).toEqual(expect.any(String));
    expect(checked.plan.map((row) => [row.row, row.email, row.name])).toEqual([
      [2, emails[0], 'Import One'],
      [3, emails[1], 'Two, Import'],
      [4, emails[2], 'Import Three'],
    ]);
    expect(checked.plan[0]).toMatchObject({ site: { id: org.siteX.id }, department: { id: org.department.id }, team: { id: org.teamA.id } });
    expect(checked.plan.every((row) => row.manager?.id === lead.user.id)).toBe(true);
    expect(await usersWithEmails(emails)).toEqual([]);
    expect(emails.flatMap((e) => t.invitations.to(e))).toEqual([]);

    const applied = await apply(content, checked.planId!).expect(201);
    const result = bodyOf<{ planId: string; createdCount: number; userIds: string[] }>(applied);
    expect(result).toMatchObject({ planId: checked.planId, createdCount: 3 });

    const created = await usersWithEmails(emails);
    expect(created).toHaveLength(3);
    expect(created.every((u) => u.status === 'INVITED' && u.invitationExpiresAt !== null && u.passwordHash === null)).toBe(true);
    expect(created.find((u) => u.email === emails[1])).toMatchObject({ phone: '+919876500001', locale: 'hi', timezone: 'Asia/Kolkata' });
    for (const user of created) {
      expect(await roleAssignmentsOf(owner, tenant.id, user.id)).toEqual([{ scope: 'SELF', scopeId: null, role: { systemKey: 'EMPLOYEE' } }]);
      expect(t.invitations.to(user.email)).toHaveLength(1);
      const audits = await auditActions(owner, tenant.id, user.id);
      expect(audits.map((a) => a.action)).toEqual(['user.created']);
      expect(audits[0].after).toMatchObject({ source: 'import', importId: checked.planId, email: '[redacted]' });
    }
    const importAudits = await auditActions(owner, tenant.id, checked.planId!);
    expect(importAudits.map((a) => a.action)).toEqual(['user_import.validated', 'user_import.applied']);
    expect(importAudits[1].after).toMatchObject({ status: 'APPLIED', createdCount: 3 });

    expectProblem(await apply(content, checked.planId!), 409, 'import-plan-used');
    expect(await usersWithEmails(emails)).toHaveLength(3);
  });

  it('creates the users once when the same plan is applied twice at the same time', async () => {
    const emails = [email(), email(), email()];
    const content = csvText(emails.map((e, i) => csvRow({ email: e, name: `Twice ${i}` })));
    const checked = await dryRun(content);
    const responses = await Promise.all([apply(content, checked.planId!), apply(content, checked.planId!)]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect((responses.find((r) => r.status === 409)!.body as { type: string }).type).toBe(problemType('import-plan-used'));
    expect(await usersWithEmails(emails)).toHaveLength(3);
    const plan = await runInTenant(owner, tenant.id, (tx) => tx.userImport.findUniqueOrThrow({ where: { id: checked.planId! } }));
    expect(plan).toMatchObject({ status: 'APPLIED', createdCount: 3, fileSha256: null });
    expect((await auditActions(owner, tenant.id, checked.planId!)).filter((a) => a.action === 'user_import.applied')).toHaveLength(1);
  });

  it('keeps the file hash only until the plan is applied or expires, and never in the audit log', async () => {
    const appliedFile = csvText([csvRow({ email: email(), name: 'Hash applied' })]);
    const applied = await dryRun(appliedFile);
    const pending = await dryRun(csvText([csvRow({ email: email(), name: 'Hash pending' })]));
    const stored = (id: string) => runInTenant(owner, tenant.id, (tx) => tx.userImport.findUniqueOrThrow({ where: { id } }));
    expect((await stored(applied.planId!)).fileSha256).toBe(applied.fileSha256);

    await apply(appliedFile, applied.planId!).expect(201);
    expect((await stored(applied.planId!)).fileSha256).toBeNull();
    for (const planId of [applied.planId!, pending.planId!]) {
      expect(auditText(await auditActions(owner, tenant.id, planId))).not.toMatch(/[0-9a-f]{64}/);
    }

    t.clock.advance(IMPORT_PLAN_TTL_MINUTES * 60_000 + 1000);
    admin = { ...admin, cookie: await signIn(t.server, tenant.slug, admin.user.email) };
    expect((await stored(pending.planId!)).fileSha256).toBe(pending.fileSha256);
    await dryRun(csvText([csvRow({ email: email(), name: 'Next import' })]));
    expect(await stored(pending.planId!)).toMatchObject({ status: 'VALIDATED', fileSha256: null });
  });

  it('applies a plan up to 30 minutes after the dry run', async () => {
    const content = csvText([csvRow({ email: email(), name: 'Just in time' })]);
    const checked = await dryRun(content);
    t.clock.advance(IMPORT_PLAN_TTL_MINUTES * 60_000 - 60_000);
    admin = { ...admin, cookie: await signIn(t.server, tenant.slug, admin.user.email) };
    await apply(content, checked.planId!).expect(201);
  });

  it('validates every row again at apply time', async () => {
    const site = await runInTenant(owner, tenant.id, (tx) =>
      tx.site.create({ data: { tenantId: tenant.id, name: `Revalidated ${tag()}`, timezone: 'UTC', legalEntityId: org.legalEntity.id } }),
    );
    const boss = await seedSignedInUser(owner, t.server, tenant);
    const code = `RV-${tag()}`;
    const emails = [email(), email(), email(), email(), email()];
    const content = csvText([
      csvRow({ email: emails[0], name: 'Unit closes', site: site.name }),
      csvRow({ email: emails[1], name: 'Manager leaves', manager: boss.user.email }),
      csvRow({ email: emails[2], name: 'Phone taken', phone: '+14155550188' }),
      csvRow({ email: emails[3], name: 'Code taken', employeeCode: code }),
      csvRow({ email: emails[4], name: 'Still fine' }),
    ]);
    const checked = await dryRun(content);
    expect(checked.errors).toEqual([]);

    await runInTenant(owner, tenant.id, async (tx) => {
      await tx.site.update({ where: { id: site.id }, data: { deletedAt: new Date() } });
      await tx.user.update({ where: { id: boss.user.id }, data: { status: 'DEACTIVATED' } });
    });
    await createUserViaApi(t.server, admin.cookie, { phone: '+14155550188', employeeCode: code });

    const response = await apply(content, checked.planId!);
    expectProblem(response, 409, 'import-plan-stale');
    expect((response.body as { rowErrors: { row: number; column: string }[] }).rowErrors.map((e) => [e.row, e.column])).toEqual([
      [2, 'site'],
      [3, 'manager'],
      [4, 'phone'],
      [5, 'employeeCode'],
    ]);
    expect(await usersWithEmails(emails)).toEqual([]);
    expect((await runInTenant(owner, tenant.id, (tx) => tx.userImport.findUniqueOrThrow({ where: { id: checked.planId! } }))).status).toBe('VALIDATED');
  });

  it('refuses to apply a file other than the one that was checked', async () => {
    const original = csvText([csvRow({ email: email(), name: 'Original' })]);
    const checked = await dryRun(original);
    const swapped = original.replace('Original', 'Swapped!');
    const response = await apply(swapped, checked.planId!);
    expectProblem(response, 409, 'import-file-mismatch');
    expect(await usersWithEmails([...swapped.matchAll(/import-[\w-]+@example\.test/g)].map((m) => m[0]))).toEqual([]);

    await apply(original, checked.planId!).expect(201);
  });

  it('expires plans, keeps them to the actor who ran the dry run, and needs a plan id', async () => {
    const content = csvText([csvRow({ email: email(), name: 'Late' })]);
    const checked = await dryRun(content);
    const otherAdmin = await seedSignedInUser(owner, t.server, tenant, 'TENANT_ADMIN');
    expectProblem(await apply(content, checked.planId!, otherAdmin.cookie), 404, 'not-found');
    expectProblem(await apply(content, randomUUID()), 404, 'not-found');
    expect((await uploadCsv(t.server, '/users/import/apply', admin.cookie, content)).status).toBe(400);
    expect((await uploadCsv(t.server, '/users/import/apply', admin.cookie, content, { planId: 'nope' })).status).toBe(400);

    t.clock.advance(IMPORT_PLAN_TTL_MINUTES * 60_000 + 1000);
    admin = { ...admin, cookie: await signIn(t.server, tenant.slug, admin.user.email) };
    expectProblem(await apply(content, checked.planId!), 409, 'import-plan-expired');
  });

  it('applies all or nothing: a row that became invalid after the dry run stops the whole import', async () => {
    const emails = [email(), email()];
    const content = csvText(emails.map((e, i) => csvRow({ email: e, name: `Stale ${i}` })));
    const checked = await dryRun(content);
    await createUserViaApi(t.server, admin.cookie, { email: emails[1] });

    const response = await apply(content, checked.planId!);
    expectProblem(response, 409, 'import-plan-stale');
    expect(response.body).toMatchObject({ rowErrors: [{ row: 3, column: 'email' }] });
    expect((await usersWithEmails(emails)).map((u) => u.email)).toEqual([emails[1]]);
    expect(t.invitations.to(emails[0])).toEqual([]);
  });

  it('reports duplicate emails in the file, existing emails, and invalid cells per row, and stores no plan', async () => {
    const dup = email();
    const existing = await createUserViaApi(t.server, admin.cookie);
    const checked = await dryRun(
      csvText([
        csvRow({ email: dup, name: 'First copy' }),
        csvRow({ email: dup.toUpperCase(), name: 'Second copy' }),
        csvRow({ email: existing.email, name: 'Already here' }),
        csvRow({ email: 'not-an-email', name: '', phone: '12345', locale: 'fr', timezone: 'Nowhere/Land' }),
        csvRow({ email: email(), name: 'Fine' }),
      ]),
    );
    expect(checked.planId).toBeNull();
    expect(checked.plan).toEqual([]);
    expect(checked.errors.map((e) => [e.row, e.column])).toEqual([
      [2, 'email'],
      [3, 'email'],
      [4, 'email'],
      [5, 'email'],
      [5, 'name'],
      [5, 'phone'],
      [5, 'locale'],
      [5, 'timezone'],
    ]);
    const planCount = await runInTenant(owner, tenant.id, (tx) => tx.userImport.count({ where: { fileSha256: checked.fileSha256 } }));
    expect(planCount).toBe(0);
  });

  it('rejects ambiguous and unknown sites, departments, teams, and managers', async () => {
    const shared = `Twin ${tag()}`;
    const twins = await runInTenant(owner, tenant.id, async (tx) => {
      const a = await tx.site.create({ data: { tenantId: tenant.id, name: shared, timezone: 'UTC', legalEntityId: org.legalEntity.id } });
      await tx.site.create({ data: { tenantId: tenant.id, name: shared, timezone: 'UTC', legalEntityId: org.otherEntity.id } });
      const twinTeam = `Twin team ${tag()}`;
      await tx.team.create({ data: { tenantId: tenant.id, name: twinTeam } });
      await tx.team.create({ data: { tenantId: tenant.id, name: twinTeam, departmentId: org.department.id } });
      const closed = await tx.department.create({ data: { tenantId: tenant.id, name: `Closed ${tag()}`, deletedAt: new Date() } });
      const personName = `Same Name ${tag()}`;
      for (let i = 0; i < 2; i++) {
        await tx.user.create({ data: { tenantId: tenant.id, email: `twin-${tag()}@example.test`, name: personName } });
      }
      const inactive = await tx.user.create({ data: { tenantId: tenant.id, email: `off-${tag()}@example.test`, name: `Off ${tag()}`, status: 'DEACTIVATED' } });
      return { a: a.id, twinTeam, closed: closed.name, personName, inactive: inactive.email };
    });

    const checked = await dryRun(
      csvText([
        csvRow({ email: email(), name: 'Ambiguous site', site: shared.toLowerCase() }),
        csvRow({ email: email(), name: 'Ambiguous team', team: twins.twinTeam }),
        csvRow({ email: email(), name: 'Closed department', department: twins.closed }),
        csvRow({ email: email(), name: 'Ambiguous manager', manager: twins.personName }),
        csvRow({ email: email(), name: 'Inactive manager', manager: twins.inactive }),
        csvRow({ email: email(), name: 'Unknown site id', site: randomUUID() }),
        csvRow({ email: email(), name: 'Site by id', site: twins.a }),
      ]),
    );
    expect(checked.errors.map((e) => [e.row, e.column])).toEqual([
      [2, 'site'],
      [3, 'team'],
      [4, 'department'],
      [5, 'manager'],
      [6, 'manager'],
      [7, 'site'],
    ]);
    expect(checked.errors[0].message).toContain('2 active sites have this name');
    expect(checked.errors[3].message).toContain('2 people have this name');
  });

  it('keeps a Site Admin to their own site', async () => {
    const siteAdmin = await seedSignedInUser(owner, t.server, tenant, 'SITE_ADMIN', 'SITE', org.siteX.id);
    const checked = await dryRun(
      csvText([
        csvRow({ email: email(), name: 'Own site', site: org.siteX.id }),
        csvRow({ email: email(), name: 'Other site', site: org.siteY.id }),
        csvRow({ email: email(), name: 'No site' }),
      ]),
      siteAdmin.cookie,
    );
    expect(checked.errors.map((e) => [e.row, e.column])).toEqual([
      [3, 'site'],
      [4, 'site'],
    ]);
  });

  it('rejects bad files as a whole: header, encoding, type, size, and row count', async () => {
    const row = csvRow({ email: email(), name: 'Row' }).join(',');
    expect(await fileError(`email,name\r\n${row}\r\n`)).toContain('first row must be exactly');
    expect(await fileError(`${[...IMPORT_COLUMNS].reverse().join(',')}\r\n${row}\r\n`)).toContain('first row must be exactly');
    expect(await fileError(`${IMPORT_COLUMNS.join(',')},extra\r\n${row}\r\n`)).toContain('first row must be exactly');
    expect(await fileError(csvText([]))).toContain('at least one person');
    expect(await fileError(Buffer.concat([Buffer.from(`${IMPORT_COLUMNS.join(',')}\r\n`), Buffer.from([0xff, 0xfe, 0x41])]))).toContain('UTF-8');
    expect(await fileError(`${IMPORT_COLUMNS.join(',')}\r\n"unterminated,${row}\r\n`)).toMatch(/^Line 2/);
    expect(await fileError(csvText([csvRow({ email: email(), name: 'Pdf' })]), { contentType: 'application/pdf' })).toContain('CSV');

    const tooMany = csvText(Array.from({ length: IMPORT_MAX_ROWS + 1 }, (_, i) => csvRow({ email: `bulk-${i}@example.test`, name: `Bulk ${i}` })));
    expect(await fileError(tooMany)).toContain(`at most ${IMPORT_MAX_ROWS}`);

    const tooBig = csvText([csvRow({ email: email(), name: 'Big', timezone: 'x'.repeat(2 * 1024 * 1024) })]);
    expectProblem(await uploadCsv(t.server, '/users/import/dry-run', admin.cookie, tooBig), 413, 'import-file-too-large');

    const noFile = await uploadCsv(t.server, '/users/import/dry-run', admin.cookie, '').field('other', 'x');
    expect(noFile.status).toBe(400);
  });

  it('accepts a full file of the maximum size and row count', async () => {
    const prefix = tag();
    const rows = Array.from({ length: IMPORT_MAX_ROWS }, (_, i) => csvRow({ email: `max-${prefix}-${i}@example.test`, name: `Max ${i}` }));
    const content = csvText(rows);
    const checked = await dryRun(content);
    expect(checked.errors).toEqual([]);
    const result = bodyOf<{ createdCount: number; userIds: string[] }>(await apply(content, checked.planId!).expect(201));
    expect(result.createdCount).toBe(IMPORT_MAX_ROWS);
    const created = new Set(result.userIds);
    const jobs = t.invitationJobs.filter((job) => created.has(job.userId));
    expect(jobs).toHaveLength(IMPORT_MAX_ROWS);
    expect(jobs.every((job) => job.tenantId === tenant.id && Object.keys(job).sort().join() === 'tenantId,userId')).toBe(true);
    const employees = await runInTenant(owner, tenant.id, (tx) =>
      tx.roleAssignment.count({ where: { role: { systemKey: 'EMPLOYEE' }, scope: 'SELF', user: { email: { startsWith: `max-${prefix}-` } } } }),
    );
    expect(employees).toBe(IMPORT_MAX_ROWS);
  }, 120_000);

  it('returns an error report CSV with formula cells neutralized', async () => {
    const good = email();
    const content = csvText([
      csvRow({ email: '"=HYPERLINK(""http://example.test"")"', name: '+cmd', employeeCode: '-1', phone: '@SUM(A1)' }),
      csvRow({ email: good, name: 'Fine row' }),
      csvRow({ email: 'bad', name: '\tTabbed' }),
    ]);
    const response = await uploadCsv(t.server, '/users/import/error-report', admin.cookie, content).buffer(true);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toMatch(/^text\/csv/);
    expect(response.headers['content-disposition']).toMatch(/attachment/);
    const lines = response.text.replace(/^\uFEFF/, '').trimEnd().split('\r\n');
    expect(lines[0]).toBe(['row', ...IMPORT_COLUMNS, 'errors'].join(','));
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/^2,"'=HYPERLINK\(""http:\/\/example\.test""\)",'\+cmd,'-1,'@SUM\(A1\),/);
    expect(lines[2]).toMatch(/^4,bad,/);
    expect(response.text).not.toContain(good);
    for (const line of lines.slice(1)) {
      for (const cell of line.split(',')) {
        expect(cell, line).not.toMatch(/^"?[=+\-@\t]/);
      }
    }
  });

  it('needs users:write; managers and employees cannot import', async () => {
    const manager = await seedSignedInUser(owner, t.server, tenant, 'MANAGER', 'REPORTS');
    await placeUser(owner, tenant.id, lead.user.id, { managerId: manager.user.id });
    const content = csvText([csvRow({ email: email(), name: 'Denied' })]);
    for (const path of ['/users/import/dry-run', '/users/import/apply', '/users/import/error-report']) {
      expectProblem(await uploadCsv(t.server, path, manager.cookie, content, { planId: randomUUID() }), 403, 'permission-denied');
    }
    expectProblem(await apiGet(t.server, '/users/import/template').set('Cookie', manager.cookie), 403, 'permission-denied');
  });
});
