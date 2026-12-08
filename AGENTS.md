# AGENTS.md: Task Tracker backend

1. **Inherit root rules.** Before work, read `../AGENTS.md` and follow its Owner Workflow Decisions, Golden Rules, and Agent Efficiency & Guardrails.
2. **Scope and stack.** NestJS (TypeScript), Prisma (PostgreSQL 16), and BullMQ. Never import from `../task-tracker-frontend/`.
3. **Targeted reading.** Read only the active row in `../docs/PHASES.md`, relevant sections of `../PROJECT_SPEC.md`, and relevant entries in `../docs/DECISIONS.md`. Never read `node_modules/`, `dist/`, or lockfiles.
4. **Verification gate.** Before marking backend work done, run `npm run lint`, `npm run typecheck`, `npm run test`, and `npm run build`; also run `npm run test:e2e` if endpoints or migrations changed. Follow the two-attempt circuit breaker in `../AGENTS.md` if a command fails.
5. **OpenAPI contract.** CI publishes the generated OpenAPI artifact. After API changes, verify the export and record affected contract/docs; do not edit generated OpenAPI by hand. Refresh the frontend pin only when the owner authorizes frontend work, currently deferred until deliverable 15 backend completion.
