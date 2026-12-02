import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

// The Prisma CLI runs migrations as the owner role. The app connects as app_user through DATABASE_URL.
// The URL stays optional so `prisma generate` and `prisma validate` work in CI without a database.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.MIGRATION_DATABASE_URL },
});
