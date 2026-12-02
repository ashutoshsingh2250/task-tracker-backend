-- CreateEnum
CREATE TYPE "OtpPurpose" AS ENUM ('PASSWORD_RESET');

-- CreateEnum
CREATE TYPE "OtpChannel" AS ENUM ('EMAIL', 'SMS');

-- AlterTable
ALTER TABLE "users" ADD COLUMN     "mfaLastUsedStep" INTEGER;

-- CreateTable
CREATE TABLE "otp_codes" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "purpose" "OtpPurpose" NOT NULL,
    "channel" "OtpChannel" NOT NULL,
    "codeHash" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMPTZ NOT NULL,
    "consumedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "otp_codes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "mfa_recovery_codes" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "codeHash" TEXT NOT NULL,
    "usedAt" TIMESTAMPTZ,
    "createdAt" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ NOT NULL,

    CONSTRAINT "mfa_recovery_codes_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "otp_codes_tenantId_userId_purpose_idx" ON "otp_codes"("tenantId", "userId", "purpose");

-- CreateIndex
CREATE UNIQUE INDEX "mfa_recovery_codes_codeHash_key" ON "mfa_recovery_codes"("codeHash");

-- CreateIndex
CREATE INDEX "mfa_recovery_codes_tenantId_userId_idx" ON "mfa_recovery_codes"("tenantId", "userId");

-- AddForeignKey
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "otp_codes" ADD CONSTRAINT "otp_codes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_tenantId_fkey" FOREIGN KEY ("tenantId") REFERENCES "tenants"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Row-level security for the new tenant-scoped tables (PROJECT_SPEC.md Section 6.3).
ALTER TABLE "otp_codes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "otp_codes" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "otp_codes"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

ALTER TABLE "mfa_recovery_codes" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "mfa_recovery_codes" FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON "mfa_recovery_codes"
  USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);

-- OTP rows are marked consumed, never deleted by the app. Recovery codes are replaced on re-enrollment.
GRANT SELECT, INSERT, UPDATE ON "otp_codes" TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON "mfa_recovery_codes" TO app_user;

-- Login resolves the tenant slug before any tenant context exists. The function runs as its owner (this
-- migration role), which FORCE subjects to tenant_isolation, so it would see no tenants. The directory
-- policy lets the owner read tenants only while app.tenant_directory is 'on', which the function sets for
-- the one query and clears again. app_user is not named in the policy, so setting the variable itself
-- grants nothing.
CREATE POLICY tenant_directory ON "tenants"
  FOR SELECT
  TO CURRENT_USER
  USING (current_setting('app.tenant_directory', true) = 'on');

CREATE FUNCTION public.tenant_id_for_slug(p_slug text)
  RETURNS uuid
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, public
AS $$
DECLARE
  result uuid;
BEGIN
  PERFORM set_config('app.tenant_directory', 'on', true);
  SELECT t."id" INTO result FROM public."tenants" t WHERE t."slug" = p_slug AND t."status" = 'ACTIVE';
  PERFORM set_config('app.tenant_directory', '', true);
  RETURN result;
END
$$;

REVOKE ALL ON FUNCTION public.tenant_id_for_slug(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.tenant_id_for_slug(text) TO app_user;