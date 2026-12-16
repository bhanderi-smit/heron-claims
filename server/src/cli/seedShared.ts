import fs from 'node:fs';
import path from 'node:path';
import { headObjectExists, putObjectBuffer } from '../infra/s3.js';

export const SAMPLE_PDF_FILENAMES = ['sample-1.pdf', 'sample-2.pdf', 'sample-3.pdf'] as const;
export type SamplePdfFilename = (typeof SAMPLE_PDF_FILENAMES)[number];

export interface SharedSamplePdfAsset {
  filename: SamplePdfFilename;
  s3Key: string;
  sizeBytes: number;
  buffer: Buffer;
}

export function resolveSamplePdfBuffer(filename: SamplePdfFilename): Buffer {
  const candidates: string[] = [];
  if (process.env.SAMPLES_DIR) {
    candidates.push(path.resolve(process.env.SAMPLES_DIR, filename));
  }
  candidates.push(
    path.resolve('/app/samples', filename),
    path.resolve(process.cwd(), '../samples', filename),
    path.resolve(process.cwd(), 'samples', filename),
  );

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return fs.readFileSync(candidate);
    }
  }

  throw new Error(
    `Immutable sample PDF "${filename}" not found in any expected directory: ${candidates.join(', ')}`,
  );
}

/**
 * Idempotently uploads/reuses the 3 shared canonical sample PDFs in S3
 * under `seed/shared/sample-{1,2,3}.pdf` (ADR-012).
 */
export async function ensureSharedSamplePdfsInS3(): Promise<SharedSamplePdfAsset[]> {
  const assets: SharedSamplePdfAsset[] = [];

  for (const filename of SAMPLE_PDF_FILENAMES) {
    const buffer = resolveSamplePdfBuffer(filename);
    const s3Key = `seed/shared/${filename}`;
    const exists = await headObjectExists(s3Key);
    if (!exists) {
      await putObjectBuffer(s3Key, buffer, 'application/pdf');
    }
    assets.push({
      filename,
      s3Key,
      sizeBytes: buffer.byteLength,
      buffer,
    });
  }

  return assets;
}
