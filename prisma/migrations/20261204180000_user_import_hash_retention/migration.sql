-- A plan's file hash is a fingerprint of a file of personal data. It is needed only until the plan is applied
-- or expires, so the app clears it then. An applied plan must not keep it.

-- AlterTable
ALTER TABLE "user_imports" ALTER COLUMN "fileSha256" DROP NOT NULL;

ALTER TABLE "user_imports" ADD CONSTRAINT "user_imports_applied_without_hash"
  CHECK ("status" <> 'APPLIED' OR "fileSha256" IS NULL);
