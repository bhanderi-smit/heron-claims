import { CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';
import { getEnv } from '../config/env.js';
import { closeS3Client, getS3Client } from '../infra/s3.js';

const MAX_ATTEMPTS = 15;
const RETRY_DELAY_MS = 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHttpStatus(err: unknown): number | undefined {
  if (typeof err === 'object' && err !== null && '$metadata' in err) {
    const meta = (err as { $metadata?: { httpStatusCode?: number } }).$metadata;
    return meta?.httpStatusCode;
  }
  return undefined;
}

function getErrorName(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'name' in err) {
    return String((err as { name?: unknown }).name);
  }
  return undefined;
}

async function ensureBucket(): Promise<void> {
  const env = getEnv();
  const s3 = getS3Client();
  const bucket = env.S3_BUCKET;

  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    try {
      await s3.send(new HeadBucketCommand({ Bucket: bucket }));
      console.log(`[s3-init] Bucket "${bucket}" already exists.`);
      return;
    } catch (headErr: unknown) {
      const status = getHttpStatus(headErr);
      const name = getErrorName(headErr);
      const isMissing = status === 404 || name === 'NotFound' || name === 'NoSuchBucket';

      if (isMissing) {
        try {
          await s3.send(new CreateBucketCommand({ Bucket: bucket }));
          console.log(`[s3-init] Created S3 bucket "${bucket}".`);
          return;
        } catch (createErr: unknown) {
          const createName = getErrorName(createErr);
          if (createName === 'BucketAlreadyOwnedByYou' || createName === 'BucketAlreadyExists') {
            console.log(`[s3-init] Bucket "${bucket}" already owned/exists.`);
            return;
          }
          if (attempt === MAX_ATTEMPTS) throw createErr;
          console.warn(`[s3-init] CreateBucket attempt ${attempt}/${MAX_ATTEMPTS} failed (${String(createErr)}); retrying...`);
        }
      } else {
        if (attempt === MAX_ATTEMPTS) throw headErr;
        console.warn(`[s3-init] HeadBucket attempt ${attempt}/${MAX_ATTEMPTS} failed (${String(headErr)}); retrying...`);
      }
      await sleep(RETRY_DELAY_MS);
    }
  }
}

ensureBucket()
  .catch((err: unknown) => {
    console.error('[s3-init] Failed to initialize S3 bucket:', err);
    process.exitCode = 1;
  })
  .finally(() => {
    closeS3Client();
  });
