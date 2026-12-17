import { GetObjectCommand, HeadObjectCommand, NotFound, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';

export const SELFIE_CONTENT_TYPE = 'image/jpeg';
export const SELFIE_MAX_BYTES = 2 * 1024 * 1024;
export const SELFIE_UPLOAD_TTL_SECONDS = 5 * 60;
/** How long a selfie view link works. Every view is audited, so a link is not meant to be kept or shared. */
export const SELFIE_VIEW_TTL_SECONDS = 60;

/** Selfies live under the tenant and user, so a key names whose it is. */
export function selfieKeyPrefix(tenantId: string, userId: string): string {
  return `tenants/${tenantId}/selfies/${userId}/`;
}

const SELFIE_KEY = /^tenants\/[0-9a-f-]{36}\/selfies\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/;

export function isSelfieKeyOf(key: string, tenantId: string, userId: string): boolean {
  return SELFIE_KEY.test(key) && key.startsWith(selfieKeyPrefix(tenantId, userId));
}

export interface StoredObject {
  size: number;
  contentType: string | undefined;
}

/** Object storage for selfies. Tests replace it with an in-memory store. */
export abstract class SelfieStorage {
  /** Whether storage is configured. Without it, uploads and selfie checks answer 503. */
  abstract readonly available: boolean;
  /** A presigned PUT URL for the key, valid for SELFIE_UPLOAD_TTL_SECONDS. */
  abstract presignUpload(key: string): Promise<string>;
  /** A presigned GET URL for the key, valid for SELFIE_VIEW_TTL_SECONDS. */
  abstract presignView(key: string): Promise<string>;
  /** The object's size and type, or null when it does not exist. */
  abstract head(key: string): Promise<StoredObject | null>;
}

export class UnconfiguredSelfieStorage extends SelfieStorage {
  readonly available = false;

  presignUpload(): Promise<string> {
    return Promise.reject(new Error('Selfie storage is not configured'));
  }

  presignView(): Promise<string> {
    return Promise.reject(new Error('Selfie storage is not configured'));
  }

  head(): Promise<StoredObject | null> {
    return Promise.reject(new Error('Selfie storage is not configured'));
  }
}

export class S3SelfieStorage extends SelfieStorage {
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
    super();
    // Do not sign the SDK's default CRC32 for an empty body into browser PUT URLs.
    // The caller supplies the JPEG later, so that empty-body checksum makes S3 reject it with BadDigest.
    const options = { region, credentials, forcePathStyle: true, requestChecksumCalculation: 'WHEN_REQUIRED' as const };
    this.client = new S3Client({ ...options, endpoint });
    this.signer = new S3Client({ ...options, endpoint: publicEndpoint });
  }

  presignUpload(key: string): Promise<string> {
    const command = new PutObjectCommand({ Bucket: this.bucket, Key: key, ContentType: SELFIE_CONTENT_TYPE });
    return getSignedUrl(this.signer, command, { expiresIn: SELFIE_UPLOAD_TTL_SECONDS });
  }

  presignView(key: string): Promise<string> {
    return getSignedUrl(this.signer, new GetObjectCommand({ Bucket: this.bucket, Key: key }), { expiresIn: SELFIE_VIEW_TTL_SECONDS });
  }

  async head(key: string): Promise<StoredObject | null> {
    try {
      const object = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: object.ContentLength ?? 0, contentType: object.ContentType };
    } catch (error) {
      if (error instanceof NotFound || (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode === 404) {
        return null;
      }
      throw error;
    }
  }
}

export function createSelfieStorage(env: Env, secrets: Secrets): SelfieStorage {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !secrets.s3Credentials) {
    return new UnconfiguredSelfieStorage();
  }
  return new S3SelfieStorage(env.S3_ENDPOINT, env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT, env.S3_BUCKET, env.S3_REGION, secrets.s3Credentials);
}
