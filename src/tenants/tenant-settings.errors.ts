import { DomainError } from '../common/problems.js';

export class TenantSettingsValidationError extends DomainError {
  constructor(field: string, message: string) {
    super({ status: 400, code: 'validation-failed', title: 'The request has invalid fields', extensions: { errors: [{ field, messages: [message] }] } });
  }
}

export class TenantSettingsTimezoneLockedError extends DomainError {
  constructor() {
    super({ status: 409, code: 'tenant-timezone-locked', title: 'Tenant timezone is locked after attendance punches exist' });
  }
}

export class TenantLogoStorageUnavailableError extends DomainError {
  constructor() {
    super({ status: 503, code: 'tenant-logo-storage-unavailable', title: 'Tenant logo storage is unavailable' });
  }
}
