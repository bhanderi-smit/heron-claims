import multer from 'multer';
import { badRequest, payloadTooLarge } from '../errors.js';

export const MAX_PDF_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

const PDF_MAGIC_HEADER = Buffer.from('%PDF-', 'ascii');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_PDF_SIZE_BYTES,
    files: 1,
    fields: 10,
  },
});

export const uploadClaimPdfSingle = upload.single('file');

export function validateUploadedPdf(file: Express.Multer.File | undefined): Express.Multer.File {
  if (!file) {
    throw badRequest('FILE_REQUIRED', 'A PDF file must be uploaded in the "file" field');
  }

  if (file.size === 0 || file.buffer.byteLength === 0) {
    throw badRequest('EMPTY_FILE', 'Uploaded PDF file is empty');
  }

  if (file.size > MAX_PDF_SIZE_BYTES || file.buffer.byteLength > MAX_PDF_SIZE_BYTES) {
    throw payloadTooLarge('FILE_TOO_LARGE', 'PDF file exceeds the maximum allowed size of 10 MB');
  }

  const normalizedMime = file.mimetype.split(';')[0]?.trim().toLowerCase() ?? '';
  if (normalizedMime !== 'application/pdf') {
    throw badRequest(
      'INVALID_FILE_TYPE',
      'Only application/pdf files are accepted',
    );
  }

  if (
    file.buffer.byteLength < PDF_MAGIC_HEADER.byteLength ||
    !file.buffer.subarray(0, PDF_MAGIC_HEADER.byteLength).equals(PDF_MAGIC_HEADER)
  ) {
    throw badRequest(
      'INVALID_PDF_HEADER',
      'Uploaded file is not a valid PDF document (missing %PDF- header)',
    );
  }

  return file;
}
