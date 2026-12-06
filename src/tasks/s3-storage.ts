import { PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import type { Env } from '../config/env.js';
import type { Secrets } from '../config/secrets.js';

export interface PresignedUpload {
  uploadUrl: string;
  objectKey: string;
}

export class S3UnavailableError extends Error {
  constructor() {
    super('Object storage is not configured.');
    this.name = 'S3UnavailableError';
  }
}

export function getS3Presigner(env: Env, secrets: Secrets): { available: boolean; presignUpload: (key: string, contentType: string, sizeBytes: number) => Promise<PresignedUpload> } {
  if (!env.S3_ENDPOINT || !env.S3_BUCKET || !secrets.s3Credentials) {
    return {
      available: false,
      presignUpload: () => Promise.reject(new S3UnavailableError()),
    };
  }

  const signer = new S3Client({
    region: env.S3_REGION,
    credentials: secrets.s3Credentials,
    forcePathStyle: true,
    endpoint: env.S3_PUBLIC_ENDPOINT ?? env.S3_ENDPOINT,
  });
  const bucket = env.S3_BUCKET;

  return {
    available: true,
    presignUpload: async (key, contentType, sizeBytes) => {
      const command = new PutObjectCommand({ Bucket: bucket, Key: key, ContentType: contentType, ContentLength: sizeBytes });
      const uploadUrl = await getSignedUrl(signer, command, { expiresIn: 5 * 60, signableHeaders: new Set(['content-type', 'content-length']) });
      return { uploadUrl, objectKey: key };
    },
  };
}
