import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';

export const REPORT_STORAGE = Symbol('REPORT_STORAGE');

/** How long a report export download link stays valid (PROJECT_SPEC.md Section 8.8: 15 minutes). */
export const EXPORT_VIEW_TTL_SECONDS = 15 * 60;

/** Exports live under the tenant, keyed by the export row: exports/<tenantId>/<exportId>.<ext>. */
export function exportObjectKey(tenantId: string, exportId: string, extension: string): string {
  return `exports/${tenantId}/${exportId}.${extension}`;
}

/**
 * Object storage for report exports. The worker uploads the finished file; the API hands back a signed
 * GET that expires after EXPORT_VIEW_TTL_SECONDS. Without S3 configuration neither works, and the API
 * answers 503 the way the selfie routes do (docs/DECISIONS.md, "Report exports").
 */
export interface ExportStorage {
  readonly available: boolean;
  /** Uploads the finished file under the key, with its content type. */
  upload(key: string, bytes: Buffer, contentType: string): Promise<void>;
  /** A signed GET URL for the key, valid for EXPORT_VIEW_TTL_SECONDS. */
  presignView(key: string, contentType: string): Promise<string>;
}

export class UnconfiguredExportStorage implements ExportStorage {
  readonly available = false;

  upload(): Promise<void> {
    return Promise.reject(new Error('Object storage is not configured'));
  }

  presignView(): Promise<string> {
    return Promise.reject(new Error('Object storage is not configured'));
  }
}

export class S3ExportStorage implements ExportStorage {
  readonly available = true;
  private readonly client: S3Client;
  private readonly signer: S3Client;

  constructor(
    endpoint: string,
    publicEndpoint: string,
    private readonly bucket: string,
    region: string,
    credentials: { accessKeyId: string; secretAccessKey: string },
  ) {
    const options = { region, credentials, forcePathStyle: true };
    this.client = new S3Client({ ...options, endpoint });
    this.signer = new S3Client({ ...options, endpoint: publicEndpoint });
  }

  async upload(key: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: bytes, ContentType: contentType }),
    );
  }

  presignView(key: string, contentType: string): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket, Key: key, ResponseContentType: contentType, ResponseContentDisposition: `attachment` }), { expiresIn: EXPORT_VIEW_TTL_SECONDS });
  }
}

export function createExportStorage(env: Env, secrets: Secrets): ExportStorage {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !secrets.s3Credentials) {
    return new UnconfiguredExportStorage();
  }
  return new S3ExportStorage(env.S3_ENDPOINT, env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT, env.S3_BUCKET, env.S3_REGION, secrets.s3Credentials);
}
