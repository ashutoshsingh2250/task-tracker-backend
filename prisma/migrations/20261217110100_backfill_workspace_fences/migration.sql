BEGIN;
LOCK TABLE geofences IN SHARE ROW EXCLUSIVE MODE;
SELECT set_config('app.tenant_directory', 'on', true);
DO $$
DECLARE workspace uuid;
BEGIN
  FOR workspace IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', workspace::text, true);
    INSERT INTO audit_logs ("tenantId", "actorType", action, "entityType", "entityId", before, after)
      SELECT workspace, 'SYSTEM', 'geofence.updated', 'Geofence', id::text,
             jsonb_build_object('radiusM', "radiusM"), jsonb_build_object('radiusM', 500)
      FROM geofences WHERE "tenantId" = workspace AND "radiusM" <> 500;
    UPDATE geofences SET "radiusM" = 500 WHERE "tenantId" = workspace AND "radiusM" <> 500;
  END LOOP;
END $$;
COMMIT;
