# AGENTS.md: Task Tracker backend

This repository is the backend of Task Tracker. It is cloned into `task-tracker/task-tracker-backend/`, next to the root repository (docs and infra) and the frontend repository (`task-tracker/task-tracker-frontend/`).

Before any work, read:

1. `../AGENTS.md` (working rules; they apply here in full)
2. `../PROJECT_SPEC.md` (scope, stack, data model, phases)

The OpenAPI document is the contract with the frontend. CI publishes it as the `openapi-<commit>` artifact on every run. The frontend pins a copy by backend commit, so API changes reach the frontend only when it pulls a new pin.
