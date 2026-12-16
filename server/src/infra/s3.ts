import { Readable } from 'node:stream';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getEnv } from '../config/env.js';

let s3Client: S3Client | null = null;

export function getS3Client(): S3Client {
  if (!s3Client) {
    const env = getEnv();
    s3Client = new S3Client({
      region: env.S3_REGION,
      endpoint: env.S3_ENDPOINT,
      forcePathStyle: env.S3_FORCE_PATH_STYLE,
      credentials: {
        accessKeyId: env.S3_ACCESS_KEY_ID,
        secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      },
    });
  }
  return s3Client;
}

export function closeS3Client(): void {
  if (s3Client) {
    s3Client.destroy();
    s3Client = null;
  }
}

export function sanitizePdfFilename(originalName: string): string {
  const base = originalName
    .replace(/\\/g, '/')
    .split('/')
    .pop() ?? 'claim.pdf';
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+/, '')
    .slice(0, 180);
  if (!cleaned || cleaned === '.') {
    return 'claim.pdf';
  }
  return cleaned.toLowerCase().endsWith('.pdf') ? cleaned : `${cleaned}.pdf`;
}

export function buildClaimPdfS3Key(
  organisationId: string,
  claimId: string,
  filename: string,
): string {
  const safeName = sanitizePdfFilename(filename);
  return `claims/${organisationId}/${claimId}/${safeName}`.slice(0, 512);
}

export function buildExportCsvS3Key(organisationId: string, exportJobId: string): string {
  return `exports/${organisationId}/${exportJobId}.csv`.slice(0, 512);
}

export async function headObjectExists(key: string): Promise<boolean> {
  const env = getEnv();
  const s3 = getS3Client();
  try {
    await s3.send(
      new HeadObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
      }),
    );
    return true;
  } catch (err: unknown) {
    const metaStatus =
      typeof err === 'object' && err !== null && '$metadata' in err
        ? (err as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode
        : undefined;
    const errName =
      typeof err === 'object' && err !== null && 'name' in err
        ? String((err as { name?: unknown }).name)
        : undefined;
    if (metaStatus === 404 || errName === 'NotFound' || errName === 'NoSuchKey') {
      return false;
    }
    throw err;
  }
}

export async function uploadStreamToS3(
  key: string,
  bodyStream: Readable,
  contentType: string,
): Promise<void> {
  const env = getEnv();
  const s3 = getS3Client();
  const upload = new Upload({
    client: s3,
    params: {
      Bucket: env.S3_BUCKET,
      Key: key,
      Body: bodyStream,
      ContentType: contentType,
    },
    partSize: 5 * 1024 * 1024, // 5 MiB S3 minimum multipart chunk
    queueSize: 2, // bounded concurrency for low constant memory
    leavePartsOnError: false,
  });
  await upload.done();
}

export async function putObjectBuffer(
  key: string,
  body: Buffer,
  contentType: string,
): Promise<void> {
  const env = getEnv();
  const s3 = getS3Client();
  await s3.send(
    new PutObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
      Body: body,
      ContentType: contentType,
      ContentLength: body.byteLength,
    }),
  );
}

export async function getObjectBuffer(key: string): Promise<Buffer> {
  const env = getEnv();
  const s3 = getS3Client();
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
    }),
  );
  if (!response.Body) {
    throw new Error(`S3 object "${key}" returned empty body`);
  }
  const bytes = await response.Body.transformToByteArray();
  return Buffer.from(bytes);
}

export async function getObjectStream(key: string): Promise<{
  stream: Readable;
  contentType?: string;
  contentLength?: number;
}> {
  const env = getEnv();
  const s3 = getS3Client();
  const response = await s3.send(
    new GetObjectCommand({
      Bucket: env.S3_BUCKET,
      Key: key,
    }),
  );
  if (!response.Body) {
    throw new Error(`S3 object "${key}" returned empty body`);
  }

  let stream: Readable;
  if (response.Body instanceof Readable) {
    stream = response.Body;
  } else {
    const bytes = await response.Body.transformToByteArray();
    stream = Readable.from(Buffer.from(bytes));
  }

  return {
    stream,
    contentType: response.ContentType,
    contentLength: response.ContentLength,
  };
}

export async function deleteObjectQuietly(key: string): Promise<void> {
  try {
    const env = getEnv();
    const s3 = getS3Client();
    await s3.send(
      new DeleteObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
      }),
    );
  } catch {
    // Best-effort cleanup
  }
}
