import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import type { ExportJobStatus } from '../../domain/enums.js';
import { getDbPool } from '../../infra/db.js';
import { getLogger } from '../../infra/logger.js';
import { getObjectStream } from '../../infra/s3.js';
import { conflict, forbidden, notFound } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';

const UUID_LIKE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ExportJobRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  requested_by_user_id: string;
  filters_json: string | Record<string, unknown>;
  status: ExportJobStatus;
  row_count: number | null;
  s3_key: string | null;
  error_message: string | null;
  created_at: Date | string;
  completed_at: Date | string | null;
}

export interface ExportJobDto {
  id: string;
  organisationId: string;
  requestedByUserId: string;
  filters: Record<string, unknown>;
  status: ExportJobStatus;
  rowCount: number | null;
  downloadUrl: string | null;
  errorMessage: string | null;
  createdAt: string;
  completedAt: string | null;
}

function toIsoString(val: Date | string): string {
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export function toExportJobDto(row: ExportJobRow): ExportJobDto {
  let filters: Record<string, unknown> = {};
  if (typeof row.filters_json === 'string') {
    try {
      filters = JSON.parse(row.filters_json) as Record<string, unknown>;
    } catch {
      filters = {};
    }
  } else if (row.filters_json && typeof row.filters_json === 'object') {
    filters = row.filters_json;
  }

  return {
    id: row.id,
    organisationId: row.organisation_id,
    requestedByUserId: row.requested_by_user_id,
    filters,
    status: row.status,
    rowCount: row.row_count !== null ? Number(row.row_count) : null,
    // Relative API download proxy — never exposes internal S3 endpoints or keys
    downloadUrl: row.status === 'READY' && row.s3_key ? `/api/v1/exports/${row.id}/download` : null,
    errorMessage: row.error_message,
    createdAt: toIsoString(row.created_at),
    completedAt: row.completed_at ? toIsoString(row.completed_at) : null,
  };
}

async function loadAuthorizedExportJob(
  exportId: string,
  organisationId: string,
  userId: string,
  role: string,
): Promise<ExportJobRow> {
  if (!UUID_LIKE_RE.test(exportId)) {
    throw notFound('EXPORT_NOT_FOUND', 'Export job not found');
  }

  const pool = getDbPool();
  const [rows] = await pool.execute<ExportJobRow[]>(
    `SELECT
       id, organisation_id, requested_by_user_id, filters_json,
       status, row_count, s3_key, error_message, created_at, completed_at
     FROM export_jobs
     WHERE id = ? AND organisation_id = ?
     LIMIT 1`,
    [exportId, organisationId],
  );

  const job = rows[0];
  // Strictly 404 for cross-organisation or non-existent export IDs (no cross-tenant UUID enumeration)
  if (!job) {
    throw notFound('EXPORT_NOT_FOUND', 'Export job not found');
  }

  // Within the same organisation, only the requester or an ADMIN may inspect/download the export
  if (job.requested_by_user_id !== userId && role !== 'ADMIN') {
    throw forbidden('FORBIDDEN', 'You do not have permission to access this export job');
  }

  return job;
}

export function createExportsRouter(): Router {
  const router = Router();

  router.use(requireAuth);

  // GET /api/v1/exports/:id
  router.get('/:id', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const job = await loadAuthorizedExportJob(
      String(req.params.id ?? ''),
      auth.organisationId,
      auth.userId,
      auth.role,
    );

    res.status(200).json({
      exportJob: toExportJobDto(job),
    });
  });

  // GET /api/v1/exports/:id/download — Streams CSV from S3 through Express API (never exposes S3 URLs)
  router.get('/:id/download', async (req: Request, res: Response) => {
    const auth = req.auth!;
    const job = await loadAuthorizedExportJob(
      String(req.params.id ?? ''),
      auth.organisationId,
      auth.userId,
      auth.role,
    );

    if (job.status !== 'READY' || !job.s3_key) {
      throw conflict(
        'EXPORT_NOT_READY',
        `Export job is currently ${job.status} and not ready for download`,
      );
    }

    const { stream, contentLength } = await getObjectStream(job.s3_key);
    const filename = `claims-export-${job.id.slice(0, 8)}.csv`;

    res.status(200);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Accel-Buffering', 'no');
    if (contentLength !== undefined) {
      res.setHeader('Content-Length', String(contentLength));
    }

    res.on('close', () => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    });

    stream.on('error', (err) => {
      getLogger().error(
        {
          err,
          event: 'export.s3_stream_error',
          exportJobId: job.id,
          organisationId: auth.organisationId,
        },
        'Failed to stream exported CSV from S3',
      );
      if (!res.headersSent) {
        res.status(502).json({
          error: {
            code: 'EXPORT_STREAM_ERROR',
            message: 'Failed to stream exported CSV file',
          },
        });
      } else {
        res.destroy();
      }
    });

    stream.pipe(res);
  });

  return router;
}
