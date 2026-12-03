import { DomainError } from '../common/problems.js';

export class PermissionDeniedError extends DomainError {
  constructor(detail?: string) {
    super({ status: 403, code: 'permission-denied', title: 'You do not have permission for this action', detail });
  }
}

export class OutOfScopeError extends DomainError {
  constructor(detail?: string) {
    super({ status: 403, code: 'out-of-scope', title: 'This is outside your scope', detail });
  }
}

export class NotFoundError extends DomainError {
  constructor(entity: string) {
    super({ status: 404, code: 'not-found', title: `${entity} not found` });
  }
}

export class SystemRoleImmutableError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'system-role-immutable',
      title: 'System roles cannot be changed',
      detail: 'Create a custom role with the permissions you need instead.',
    });
  }
}

export class LastTenantAdminError extends DomainError {
  constructor() {
    super({
      status: 409,
      code: 'last-tenant-admin',
      title: 'The tenant needs an active Tenant Admin',
      detail: 'Make another active user a Tenant Admin first.',
    });
  }
}

export class RoleNameTakenError extends DomainError {
  constructor() {
    super({ status: 409, code: 'role-name-taken', title: 'A role with this name already exists' });
  }
}

export class RoleAssignmentExistsError extends DomainError {
  constructor() {
    super({ status: 409, code: 'role-assignment-exists', title: 'The user already has this role at this scope' });
  }
}
