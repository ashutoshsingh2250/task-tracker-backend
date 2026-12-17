BEGIN;
SELECT set_config('app.tenant_directory', 'on', true);
DO $$
DECLARE workspace uuid;
BEGIN
  FOR workspace IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', workspace::text, true);

    INSERT INTO audit_logs ("tenantId", "actorType", action, "entityType", "entityId", before, after)
      SELECT workspace, 'SYSTEM', 'attendance_policy.updated', 'Tenant', workspace::text,
             jsonb_build_object('accuracyThresholdM', 100), jsonb_build_object('accuracyThresholdM', 500)
      FROM tenants
      WHERE id = workspace AND settings #>> '{attendance,accuracyThresholdM}' = '100';

    UPDATE tenants
      SET settings = jsonb_set(settings, '{attendance,accuracyThresholdM}', '500'::jsonb, true)
      WHERE id = workspace AND settings #>> '{attendance,accuracyThresholdM}' = '100';

    INSERT INTO audit_logs ("tenantId", "actorType", action, "entityType", "entityId", before, after)
      SELECT workspace, 'SYSTEM', 'attendance_policy.updated', 'Site', id::text,
             jsonb_build_object('accuracyThresholdM', 100), jsonb_build_object('accuracyThresholdM', 500)
      FROM sites
      WHERE "tenantId" = workspace AND "attendancePolicy" #>> '{accuracyThresholdM}' = '100';

    UPDATE sites
      SET "attendancePolicy" = jsonb_set("attendancePolicy", '{accuracyThresholdM}', '500'::jsonb, true)
      WHERE "tenantId" = workspace AND "attendancePolicy" #>> '{accuracyThresholdM}' = '100';
  END LOOP;
END $$;
COMMIT;
