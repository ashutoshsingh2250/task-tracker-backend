import {
  BadRequestException,
  type CallHandler,
  type ExecutionContext,
  Injectable,
  PayloadTooLargeException,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Observable } from 'rxjs';
import { RequestValidationError } from '../../common/problems.js';
import { ImportFileTooLargeError } from '../users.errors.js';
import { IMPORT_MAX_BYTES } from './user-import.service.js';

/** One file in the "file" field, kept in memory, at most IMPORT_MAX_BYTES. Plus the planId field on apply. */
const MulterCsvInterceptor = FileInterceptor('file', {
  limits: { fileSize: IMPORT_MAX_BYTES, files: 1, fields: 2, parts: 3 },
});

/** Runs after the guards, so only callers with the route's permission get their upload read. */
@Injectable()
export class CsvUploadInterceptor extends MulterCsvInterceptor {
  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<unknown>> {
    try {
      return await super.intercept(context, next);
    } catch (error) {
      if (error instanceof PayloadTooLargeException) {
        throw new ImportFileTooLargeError(IMPORT_MAX_BYTES);
      }
      if (error instanceof BadRequestException) {
        throw new RequestValidationError([{ field: 'file', messages: ['Upload one CSV file in the file field.'] }]);
      }
      throw error;
    }
  }
}
