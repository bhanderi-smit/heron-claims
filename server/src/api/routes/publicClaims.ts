import { Router, type Request, type Response } from 'express';
import type { RowDataPacket } from 'mysql2/promise';
import {
  toClaimPublicDto,
  type ClaimJoinedRow,
} from '../../domain/claimDto.js';
import { generateClaimReference } from '../../domain/claimReference.js';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '../../domain/cursor.js';
import { calculateAcknowledgementDeadline } from '../../domain/deadlines.js';
import {
  publicCreateClaimFieldsSchema,
  publicListClaimsQuerySchema,
  publicRecordPaymentSchema,
} from '../../domain/schemas.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { enqueuePdfExtractionJob } from '../../infra/queues.js';
import {
  buildClaimPdfS3Key,
  deleteObjectQuietly,
  putObjectBuffer,
  sanitizePdfFilename,
} from '../../infra/s3.js';
import { emitClaimEvent } from '../../realtime/events.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireApiKeyScope, requirePublicApiKey } from '../middleware/publicApiAuth.js';
import { uploadClaimPdfSingle, validateUploadedPdf } from '../middleware/upload.js';
import { writeAuditLog } from '../services/audit.js';
import { recordClaimPayment } from '../services/payments.js';

type ClaimQueryRow = ClaimJoinedRow & RowDataPacket;

interface OrgSlaRow extends RowDataPacket {
  timezone: string;
  acknowledgement_business_days: number;
}

interface IdRow extends RowDataPacket {
  id: string;
}

const PUBLIC_CLAIM_SELECT_COLUMNS = `
  c.id, c.organisation_id, c.claim_reference, c.external_reference, c.policy_id,
  c.status, c.priority, c.received_at, c.acknowledgement_deadline_at,
  c.acknowledged_at, c.acknowledged_by_user_id, c.overdue_notified_at,
  c.source_pdf_s3_key, c.source_pdf_filename, c.source_pdf_size_bytes,
  c.extraction_status, c.extraction_error, c.extracted_text, c.extracted_fields_json,
  c.policy_number_value, c.policyholder_name_value, c.incident_date, c.type_of_loss,
  c.amount_claimed, c.description, c.matched_rule_id, c.matched_rule_name_snapshot,
  c.required_approvals_count, c.approver_group_type, c.assessment_cycle,
  c.settlement_amount, c.excess_snapshot, c.amount_payable, c.total_paid,
  c.approved_at, c.denied_reason, c.denied_by_user_id, c.settled_at,
  c.version, c.created_by_type, c.created_by_user_id, c.created_by_api_key_id,
  c.created_at, c.updated_at,
  p.id AS p_id, p.organisation_id AS p_organisation_id,
  p.policy_number AS p_policy_number, p.policyholder_name AS p_policyholder_name,
  p.cover_type AS p_cover_type, p.excess_amount AS p_excess_amount
`;

const PUBLIC_CLAIM_BASE_JOINS = `
  FROM claims c
  LEFT JOIN policies p
    ON p.id = c.policy_id AND p.organisation_id = c.organisation_id
`;

export function createPublicClaimsRouter(): Router {
  const router = Router();

  router.use(requirePublicApiKey);

  // GET /public/v1/claims?status=&changedSince=&cursor=&limit=
  router.get('/', async (req: Request, res: Response) => {
    const publicAuth = req.publicAuth!;
    const query = publicListClaimsQuerySchema.parse(req.query);
    const pool = getDbPool();
    const now = new Date();

    const conditions: string[] = ['c.organisation_id = ?'];
    const params: Array<string | number | Date> = [publicAuth.organisationId];

    if (query.status !== undefined) {
      conditions.push('c.status = ?');
      params.push(query.status);
    }

    if (query.changedSince !== undefined) {
      conditions.push('c.updated_at >= ?');
      params.push(new Date(query.changedSince));
    }

    if (query.cursor !== undefined) {
      const decoded = decodeTimestampIdCursor(query.cursor);
      if (!decoded) {
        throw badRequest('INVALID_CURSOR', 'Invalid pagination cursor');
      }
      conditions.push('(c.updated_at > ? OR (c.updated_at = ? AND c.id > ?))');
      params.push(decoded.timestamp, decoded.timestamp, decoded.id);
    }

    const fetchLimit = query.limit + 1;

    // Uses idx_claims_org_updated_id (organisation_id, updated_at ASC, id ASC)
    const [rows] = await pool.execute<ClaimQueryRow[]>(
      `SELECT ${PUBLIC_CLAIM_SELECT_COLUMNS}
       ${PUBLIC_CLAIM_BASE_JOINS}
       WHERE ${conditions.join(' AND ')}
       ORDER BY c.updated_at ASC, c.id ASC
       LIMIT ${fetchLimit}`,
      params,
    );

    const hasMore = rows.length > query.limit;
    const pageRows = hasMore ? rows.slice(0, query.limit) : rows;
    const lastRow = pageRows[pageRows.length - 1];
    const nextCursor =
      hasMore && lastRow ? encodeTimestampIdCursor(lastRow.updated_at, lastRow.id) : null;

    res.status(200).json({
      data: pageRows.map((row) => toClaimPublicDto(row, now)),
      nextCursor,
      hasMore,
    });
  });

  // GET /public/v1/claims/:id (404 on cross-org, omits policyholderDob)
  router.get('/:id', async (req: Request, res: Response) => {
    const publicAuth = req.publicAuth!;
    const claimId = String(req.params.id ?? '');
    const pool = getDbPool();

    const [rows] = await pool.execute<ClaimQueryRow[]>(
      `SELECT ${PUBLIC_CLAIM_SELECT_COLUMNS}
       ${PUBLIC_CLAIM_BASE_JOINS}
       WHERE c.id = ? AND c.organisation_id = ?
       LIMIT 1`,
      [claimId, publicAuth.organisationId],
    );

    const claimRow = rows[0];
    if (!claimRow) {
      throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    }

    res.status(200).json({
      data: toClaimPublicDto(claimRow),
    });
  });

  // POST /public/v1/claims (READ_WRITE, multipart PDF <= 10 MB, optional externalReference with 409 guard)
  router.post(
    '/',
    requireApiKeyScope('READ_WRITE'),
    uploadClaimPdfSingle,
    async (req: Request, res: Response) => {
      const publicAuth = req.publicAuth!;
      const file = validateUploadedPdf(req.file);
      const fields = publicCreateClaimFieldsSchema.parse({
        externalReference: (req.body as { externalReference?: unknown } | undefined)
          ?.externalReference,
      });

      const pool = getDbPool();

      // Fast pre-check for duplicate non-null externalReference before S3 upload
      if (fields.externalReference !== null) {
        const [dupRows] = await pool.execute<IdRow[]>(
          `SELECT id
           FROM claims
           WHERE organisation_id = ? AND external_reference = ?
           LIMIT 1`,
          [publicAuth.organisationId, fields.externalReference],
        );
        if (dupRows[0]) {
          throw conflict(
            'DUPLICATE_EXTERNAL_REFERENCE',
            `A claim with externalReference "${fields.externalReference}" already exists in this organisation`,
          );
        }
      }

      const [orgRows] = await pool.execute<OrgSlaRow[]>(
        `SELECT timezone, acknowledgement_business_days
         FROM organisations
         WHERE id = ?
         LIMIT 1`,
        [publicAuth.organisationId],
      );
      const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';
      const orgBusinessDays = Number(orgRows[0]?.acknowledgement_business_days ?? 5);

      const claimId = generateUuidV7();
      const safeFilename = sanitizePdfFilename(file.originalname || 'claim.pdf');
      const s3Key = buildClaimPdfS3Key(publicAuth.organisationId, claimId, safeFilename);
      const receivedAt = new Date();
      const acknowledgementDeadlineAt = calculateAcknowledgementDeadline(
        receivedAt,
        orgTimezone,
        orgBusinessDays,
      );

      await putObjectBuffer(s3Key, file.buffer, 'application/pdf');

      const conn = await pool.getConnection();
      let inserted = false;
      let claimReference = '';

      try {
        for (let attempt = 0; attempt < 5; attempt++) {
          claimReference = generateClaimReference(receivedAt);
          await conn.beginTransaction();

          try {
            await conn.execute(
              `INSERT INTO claims (
                 id, organisation_id, claim_reference, external_reference, status,
                 received_at, acknowledgement_deadline_at,
                 source_pdf_s3_key, source_pdf_filename, source_pdf_size_bytes,
                 extraction_status, version, created_by_type, created_by_api_key_id,
                 created_at, updated_at
               ) VALUES (?, ?, ?, ?, 'REPORTED', ?, ?, ?, ?, ?, 'PENDING', 1, 'API_KEY', ?, ?, ?)`,
              [
                claimId,
                publicAuth.organisationId,
                claimReference,
                fields.externalReference,
                receivedAt,
                acknowledgementDeadlineAt,
                s3Key,
                safeFilename,
                file.buffer.byteLength,
                publicAuth.apiKeyId,
                receivedAt,
                receivedAt,
              ],
            );

            await writeAuditLog(conn, {
              organisationId: publicAuth.organisationId,
              entityType: 'CLAIM',
              entityId: claimId,
              action: 'CLAIM_CREATED',
              actorType: 'API_KEY',
              actorApiKeyId: publicAuth.apiKeyId,
              changes: {
                before: null,
                after: {
                  claimReference,
                  externalReference: fields.externalReference,
                  status: 'REPORTED',
                  sourcePdfFilename: safeFilename,
                  sourcePdfSizeBytes: file.buffer.byteLength,
                },
              },
            });

            await conn.commit();
            inserted = true;
            break;
          } catch (err: unknown) {
            await conn.rollback();
            const mysqlErr = err as { code?: string; message?: string };
            if (
              mysqlErr.code === 'ER_DUP_ENTRY' &&
              mysqlErr.message?.includes('idx_claims_org_extref')
            ) {
              throw conflict(
                'DUPLICATE_EXTERNAL_REFERENCE',
                `A claim with externalReference "${fields.externalReference}" already exists in this organisation`,
              );
            }
            if (
              mysqlErr.code === 'ER_DUP_ENTRY' &&
              mysqlErr.message?.includes('idx_claims_org_ref') &&
              attempt < 4
            ) {
              continue;
            }
            throw err;
          }
        }
      } catch (err) {
        if (!inserted) {
          await deleteObjectQuietly(s3Key);
        }
        throw err;
      } finally {
        conn.release();
      }

      if (!inserted) {
        await deleteObjectQuietly(s3Key);
        throw conflict('CLAIM_REFERENCE_COLLISION', 'Unable to allocate unique claim reference');
      }

      try {
        await enqueuePdfExtractionJob({
          claimId,
          organisationId: publicAuth.organisationId,
          s3Key,
        });
      } catch (err) {
        const message =
          err instanceof Error ? err.message.slice(0, 500) : 'Failed to enqueue extraction job';
        await pool.execute(
          `UPDATE claims
           SET extraction_status = 'FAILED', extraction_error = ?, updated_at = ?
           WHERE id = ? AND organisation_id = ?`,
          [message, new Date(), claimId, publicAuth.organisationId],
        );
      }

      const [rows] = await pool.execute<ClaimQueryRow[]>(
        `SELECT ${PUBLIC_CLAIM_SELECT_COLUMNS}
         ${PUBLIC_CLAIM_BASE_JOINS}
         WHERE c.id = ? AND c.organisation_id = ?
         LIMIT 1`,
        [claimId, publicAuth.organisationId],
      );

      const createdRow = rows[0]!;
      const publicDto = toClaimPublicDto(createdRow);

      await emitClaimEvent('claim:created', {
        claimId: createdRow.id,
        organisationId: createdRow.organisation_id,
        claimReference: createdRow.claim_reference,
        status: createdRow.status,
        extractionStatus: createdRow.extraction_status,
        priority: createdRow.priority,
        version: Number(createdRow.version),
        approverGroupType: createdRow.approver_group_type,
        acknowledgedByUserId: createdRow.acknowledged_by_user_id,
        totalPaid: String(createdRow.total_paid),
        amountPayable: createdRow.amount_payable !== null ? String(createdRow.amount_payable) : null,
        updatedAt: publicDto.updatedAt,
        eventKind: 'CREATED',
      });

      res.status(201).json({
        data: publicDto,
      });
    },
  );

  // POST /public/v1/claims/:id/payments (READ_WRITE, no expectedVersion, SELECT ... FOR UPDATE)
  router.post(
    '/:id/payments',
    requireApiKeyScope('READ_WRITE'),
    async (req: Request, res: Response) => {
      const publicAuth = req.publicAuth!;
      const claimId = String(req.params.id ?? '');
      const input = publicRecordPaymentSchema.parse(req.body);

      const result = await recordClaimPayment({
        organisationId: publicAuth.organisationId,
        claimId,
        amount: input.amount,
        paymentReference: input.paymentReference,
        paymentDate: input.paymentDate,
        actorType: 'API_KEY',
        actorApiKeyId: publicAuth.apiKeyId,
      });

      res.status(201).json({
        data: {
          payment: {
            id: result.payment.id,
            claimId: result.payment.claimId,
            amount: result.payment.amount,
            paymentDate: result.payment.paymentDate,
            paymentReference: result.payment.paymentReference,
            recordedByType: result.payment.recordedByType,
            recordedByApiKeyId: result.payment.recordedByApiKeyId,
            createdAt: result.payment.createdAt,
          },
          claimStatus: result.claimStatus,
          totalPaid: result.totalPaid,
          amountPayable: result.amountPayable,
        },
      });
    },
  );

  return router;
}
