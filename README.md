# Task Tracker backend

NestJS API and BullMQ worker for Task Tracker, with Prisma on PostgreSQL 16. Clone it into `task-tracker/task-tracker-backend/`, next to the root repository. The full local setup, including the Postgres, Redis, and S3 services, is in the root repository's `README.md`. Working rules are in `../AGENTS.md`.

## Setup

```bash
npm install
npm run hooks:install   # once per clone: enables the gitleaks pre-commit hook in .githooks/
```

The pre-commit hook scans staged changes with the same pinned gitleaks image as CI. Docker must be running when you commit; if it is not, the hook stops the commit and says so.

## Commands

```bash
npm run start:dev    # API in watch mode
npm run worker:dev   # BullMQ worker
npm run lint
npm run typecheck
npm run test         # unit
npm run test:e2e     # integration (needs the local Postgres and Redis)
npm run build
```
