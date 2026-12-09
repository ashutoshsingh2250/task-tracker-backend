import { DomainError } from '../common/problems.js';

/** Object storage is not configured, so an export cannot be delivered. The API mirrors the selfie pattern with 503. */
export class ExportStorageUnavailableError extends DomainError {
  constructor() {
    super({ status: 503, code: 'export-storage-unavailable', title: 'Object storage for report exports is not available', detail: 'Configure S3-compatible object storage to enable report exports.' });
  }
}

/** The export is not finished, or it failed, so there is no URL to hand out. */
export class ExportNotReadyError extends DomainError {
  constructor() {
    super({ status: 409, code: 'export-not-ready', title: 'The export is not ready', detail: 'The file is still being generated, or the export failed.' });
  }
}

/** A report type the exporter does not recognize. */
export class UnknownReportTypeError extends DomainError {
  constructor(type: string) {
    super({ status: 400, code: 'unknown-report-type', title: 'Unknown report type', detail: `${type} is not a report the exporter knows.` });
  }
}
