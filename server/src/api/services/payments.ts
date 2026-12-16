import type { RowDataPacket } from 'mysql2/promise';
import type { ClaimDetailDto, ClaimPaymentDto } from '../../domain/claimDto.js';
import { getLocalTodayIso } from '../../domain/deadlines.js';
import type { ApproverGroupType, ClaimPriority, ClaimStatus, ExtractionStatus } from '../../domain/enums.js';
import {
  addMinorUnits,
  fromMinorUnits,
  isValidPositivePayment,
  toMinorUnits,
} from '../../domain/money.js';
import { generateUuidV7 } from '../../domain/uuid.js';
import { getDbPool } from '../../infra/db.js';
import { emitClaimEvent } from '../../realtime/events.js';
import { conflict, notFound, unprocessableEntity } from '../errors.js';
import { writeAuditLog } from './audit.js';
import { dispatchWebhookEventSafely } from './webhooks.js';

interface OrgTimezoneRow extends RowDataPacket {
  timezone: string;
}

interface LockedClaimPaymentRow extends RowDataPacket {
  id: string;
  organisation_id: string;
  claim_reference: string;
  external_reference: string | null;
  status: ClaimStatus;
  extraction_status: ExtractionStatus;
  priority: ClaimPriority | null;
  approver_group_type: ApproverGroupType | null;
  acknowledged_by_user_id: string | null;
  assessment_cycle: number;
  amount_payable: string | null;
  total_paid: string;
  settled_at: Date | string | null;
  version: number;
}

export interface RecordClaimPaymentInput {
  organisationId: string;
  claimId: string;
  amount: string | number;
  paymentReference: string;
  paymentDate?: string;
  expectedVersion?: number;
  actorType: 'USER' | 'API_KEY';
  actorUserId?: string | null;
  actorUserName?: string | null;
  actorApiKeyId?: string | null;
  loadLatestClaimOnConflict?: () => Promise<ClaimDetailDto | null>;
}

export interface RecordClaimPaymentResult {
  payment: ClaimPaymentDto;
  claimStatus: ClaimStatus;
  totalPaid: string;
  amountPayable: string;
  version: number;
  settledAt: string | null;
}

/**
 * Records a payment against an APPROVED or PARTLY_PAID claim using exact integer minor-unit
 * arithmetic inside a MySQL transaction with `SELECT ... FOR UPDATE` row locking (E10).
 *
 * - Enforces amount > 0 (422 INVALID_PAYMENT_AMOUNT) and paymentDate <= localToday(org.timezone) (422 INVALID_PAYMENT_DATE).
 * - Enforces totalPaid + amount <= amountPayable (422 PAYMENT_EXCEEDS_PAYABLE).
 * - When `expectedVersion` is provided (App API), enforces optimistic locking (409 VERSION_CONFLICT + currentClaim).
 * - When `expectedVersion` is omitted (Public API / internal concurrency tests), serializes safely via `SELECT ... FOR UPDATE`
 *   while still incrementing `claims.version` so open UI sessions detect the change.
 */
export async function recordClaimPayment(
  input: RecordClaimPaymentInput,
): Promise<RecordClaimPaymentResult> {
  const amountMinor = toMinorUnits(input.amount);
  if (!isValidPositivePayment(amountMinor)) {
    throw unprocessableEntity(
      'INVALID_PAYMENT_AMOUNT',
      'Payment amount must be strictly greater than zero',
    );
  }
  const amountStr = fromMinorUnits(amountMinor);
  const paymentReference = input.paymentReference.trim();

  const pool = getDbPool();
  const [orgRows] = await pool.execute<OrgTimezoneRow[]>(
    `SELECT timezone FROM organisations WHERE id = ? LIMIT 1`,
    [input.organisationId],
  );
  const orgTimezone = orgRows[0]?.timezone ?? 'Europe/London';
  const now = new Date();
  const localToday = getLocalTodayIso(orgTimezone, now);
  const effectivePaymentDate = input.paymentDate ?? localToday;

  if (effectivePaymentDate > localToday) {
    throw unprocessableEntity(
      'INVALID_PAYMENT_DATE',
      `Payment date (${effectivePaymentDate}) cannot be in the future for organisation timezone ${orgTimezone} (today is ${localToday})`,
    );
  }

  const conn = await pool.getConnection();
  let txOpen = false;

  try {
    await conn.beginTransaction();
    txOpen = true;

    const [rows] = await conn.execute<LockedClaimPaymentRow[]>(
      `SELECT
         id, organisation_id, claim_reference, external_reference, status, extraction_status, priority,
         approver_group_type, acknowledged_by_user_id, assessment_cycle,
         amount_payable, total_paid, settled_at, version
       FROM claims
       WHERE id = ? AND organisation_id = ?
       LIMIT 1
       FOR UPDATE`,
      [input.claimId, input.organisationId],
    );

    const current = rows[0];
    if (!current) {
      throw notFound('CLAIM_NOT_FOUND', 'Claim not found');
    }

    if (input.expectedVersion !== undefined && Number(current.version) !== input.expectedVersion) {
      await conn.rollback();
      txOpen = false;
      const latest = input.loadLatestClaimOnConflict
        ? await input.loadLatestClaimOnConflict()
        : null;
      throw conflict(
        'VERSION_CONFLICT',
        'Claim was modified by another user. Reload the latest version and try again.',
        { currentClaim: latest },
      );
    }

    if (current.status !== 'APPROVED' && current.status !== 'PARTLY_PAID') {
      throw unprocessableEntity(
        'INVALID_STATUS_TRANSITION',
        `Payments can only be recorded for APPROVED or PARTLY_PAID claims (current: ${current.status})`,
      );
    }

    const amountPayableMinor =
      current.amount_payable !== null ? toMinorUnits(current.amount_payable) : 0;
    const currentTotalPaidMinor = toMinorUnits(current.total_paid);
    const newTotalPaidMinor = addMinorUnits(currentTotalPaidMinor, amountMinor);

    if (newTotalPaidMinor > amountPayableMinor) {
      const remainingStr = fromMinorUnits(Math.max(0, amountPayableMinor - currentTotalPaidMinor));
      throw unprocessableEntity(
        'PAYMENT_EXCEEDS_PAYABLE',
        `Payment of ${amountStr} exceeds remaining payable balance (${remainingStr})`,
      );
    }

    const nextStatus: ClaimStatus =
      newTotalPaidMinor === amountPayableMinor ? 'SETTLED' : 'PARTLY_PAID';
    const newTotalPaidStr = fromMinorUnits(newTotalPaidMinor);
    const amountPayableStr = fromMinorUnits(amountPayableMinor);
    const settledAt = nextStatus === 'SETTLED' ? now : null;
    const paymentId = generateUuidV7();

    await conn.execute(
      `INSERT INTO payments (
         id, organisation_id, claim_id, amount, payment_date, payment_reference,
         recorded_by_type, recorded_by_user_id, recorded_by_api_key_id, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        paymentId,
        input.organisationId,
        current.id,
        amountStr,
        effectivePaymentDate,
        paymentReference,
        input.actorType,
        input.actorType === 'USER' ? (input.actorUserId ?? null) : null,
        input.actorType === 'API_KEY' ? (input.actorApiKeyId ?? null) : null,
        now,
      ],
    );

    if (input.expectedVersion !== undefined) {
      const [updateRes] = await conn.execute(
        `UPDATE claims
         SET total_paid = ?,
             status = ?,
             settled_at = COALESCE(settled_at, ?),
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND organisation_id = ? AND version = ?`,
        [
          newTotalPaidStr,
          nextStatus,
          settledAt,
          now,
          current.id,
          input.organisationId,
          input.expectedVersion,
        ],
      );

      if (((updateRes as { affectedRows?: number }).affectedRows ?? 0) === 0) {
        await conn.rollback();
        txOpen = false;
        const latest = input.loadLatestClaimOnConflict
          ? await input.loadLatestClaimOnConflict()
          : null;
        throw conflict(
          'VERSION_CONFLICT',
          'Claim was modified by another user. Reload the latest version and try again.',
          { currentClaim: latest },
        );
      }
    } else {
      await conn.execute(
        `UPDATE claims
         SET total_paid = ?,
             status = ?,
             settled_at = COALESCE(settled_at, ?),
             version = version + 1,
             updated_at = ?
         WHERE id = ? AND organisation_id = ?`,
        [newTotalPaidStr, nextStatus, settledAt, now, current.id, input.organisationId],
      );
    }

    await writeAuditLog(conn, {
      organisationId: input.organisationId,
      entityType: 'PAYMENT',
      entityId: paymentId,
      action: 'PAYMENT_RECORDED',
      actorType: input.actorType,
      actorUserId: input.actorType === 'USER' ? (input.actorUserId ?? null) : null,
      actorApiKeyId: input.actorType === 'API_KEY' ? (input.actorApiKeyId ?? null) : null,
      changes: {
        before: null,
        after: {
          claimId: current.id,
          claimReference: current.claim_reference,
          amount: amountStr,
          paymentDate: effectivePaymentDate,
          paymentReference,
          totalPaid: newTotalPaidStr,
          amountPayable: amountPayableStr,
          claimStatus: nextStatus,
        },
      },
    });

    await writeAuditLog(conn, {
      organisationId: input.organisationId,
      entityType: 'CLAIM',
      entityId: current.id,
      action: nextStatus === 'SETTLED' ? 'CLAIM_SETTLED_BY_PAYMENT' : 'CLAIM_PAYMENT_RECORDED',
      actorType: input.actorType,
      actorUserId: input.actorType === 'USER' ? (input.actorUserId ?? null) : null,
      actorApiKeyId: input.actorType === 'API_KEY' ? (input.actorApiKeyId ?? null) : null,
      changes: {
        before: {
          status: current.status,
          totalPaid: String(current.total_paid),
        },
        after: {
          status: nextStatus,
          totalPaid: newTotalPaidStr,
          amountPayable: amountPayableStr,
          paymentId,
          paymentAmount: amountStr,
          paymentDate: effectivePaymentDate,
          paymentReference,
          settledAt: settledAt ? settledAt.toISOString() : null,
        },
      },
    });

    await conn.commit();
    txOpen = false;

    const nextVersion = Number(current.version) + 1;

    await emitClaimEvent(
      'claim:updated',
      {
        claimId: current.id,
        organisationId: current.organisation_id,
        claimReference: current.claim_reference,
        status: nextStatus,
        extractionStatus: current.extraction_status,
        priority: current.priority,
        version: nextVersion,
        approverGroupType: current.approver_group_type,
        acknowledgedByUserId: current.acknowledged_by_user_id,
        totalPaid: newTotalPaidStr,
        amountPayable: amountPayableStr,
        updatedAt: now.toISOString(),
        eventKind: nextStatus === 'SETTLED' ? 'SETTLED' : 'PAYMENT_RECORDED',
      },
      { assessmentCycle: Number(current.assessment_cycle) },
    );

    await dispatchWebhookEventSafely({
      organisationId: current.organisation_id,
      eventType: 'claim.payment_recorded',
      data: {
        claimId: current.id,
        claimReference: current.claim_reference,
        externalReference: current.external_reference,
        payment: {
          id: paymentId,
          amount: amountStr,
          paymentDate: effectivePaymentDate,
          paymentReference,
          recordedByType: input.actorType,
          createdAt: now.toISOString(),
        },
        claimStatus: nextStatus,
        totalPaid: newTotalPaidStr,
        amountPayable: amountPayableStr,
        settledAt: settledAt ? settledAt.toISOString() : null,
        version: nextVersion,
      },
    });

    if (current.status !== nextStatus) {
      await dispatchWebhookEventSafely({
        organisationId: current.organisation_id,
        eventType: 'claim.status_changed',
        data: {
          claimId: current.id,
          claimReference: current.claim_reference,
          externalReference: current.external_reference,
          previousStatus: current.status,
          status: nextStatus,
          totalPaid: newTotalPaidStr,
          amountPayable: amountPayableStr,
          settledAt: settledAt ? settledAt.toISOString() : null,
          version: nextVersion,
          updatedAt: now.toISOString(),
        },
      });
    }

    const paymentDto: ClaimPaymentDto = {
      id: paymentId,
      claimId: current.id,
      amount: amountStr,
      paymentDate: effectivePaymentDate,
      paymentReference,
      recordedByType: input.actorType,
      recordedByUserId: input.actorType === 'USER' ? (input.actorUserId ?? null) : null,
      recordedByUserName: input.actorType === 'USER' ? (input.actorUserName ?? null) : null,
      recordedByApiKeyId: input.actorType === 'API_KEY' ? (input.actorApiKeyId ?? null) : null,
      createdAt: now.toISOString(),
    };

    return {
      payment: paymentDto,
      claimStatus: nextStatus,
      totalPaid: newTotalPaidStr,
      amountPayable: amountPayableStr,
      version: nextVersion,
      settledAt: settledAt ? settledAt.toISOString() : null,
    };
  } catch (err) {
    if (txOpen) {
      await conn.rollback();
    }
    throw err;
  } finally {
    conn.release();
  }
}
