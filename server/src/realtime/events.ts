import { Emitter } from '@socket.io/redis-emitter';
import { Redis } from 'ioredis';
import type { RowDataPacket } from 'mysql2/promise';
import type { Server as SocketIOServer } from 'socket.io';
import { getEnv } from '../config/env.js';
import type { ClaimActiveViewerDto } from '../domain/claimDto.js';
import type {
  ApproverGroupType,
  ClaimPriority,
  ClaimStatus,
  ExtractionStatus,
} from '../domain/enums.js';
import { getDbPool } from '../infra/db.js';
import { getLogger } from '../infra/logger.js';

export type ClaimEventKind =
  | 'CREATED'
  | 'UPDATED'
  | 'EXTRACTION_COMPLETED'
  | 'EXTRACTION_FAILED'
  | 'EXTRACTION_RETRIED'
  | 'ACKNOWLEDGED'
  | 'SETTLEMENT_UPDATED'
  | 'APPROVED'
  | 'APPROVAL_RECORDED'
  | 'DENIED'
  | 'INFO_REQUESTED'
  | 'INFO_RESPONDED'
  | 'REASSIGNED'
  | 'PAYMENT_RECORDED'
  | 'SETTLED'
  | 'COMMENT_ADDED';

/**
 * Strictly DOB-free realtime claim event payload (E1, multi-tenant-security-review §3.6).
 * Never includes policyholderDob or nested PolicyDto.
 */
export interface ClaimEventPayload {
  claimId: string;
  organisationId: string;
  claimReference: string;
  status: ClaimStatus;
  extractionStatus: ExtractionStatus;
  priority: ClaimPriority | null;
  version: number;
  approverGroupType: ApproverGroupType | null;
  acknowledgedByUserId: string | null;
  totalPaid: string;
  amountPayable: string | null;
  updatedAt: string;
  eventKind: ClaimEventKind;
}

export interface ClaimPresenceEventPayload {
  claimId: string;
  viewers: ClaimActiveViewerDto[];
}

export interface ExportReadyEventPayload {
  exportJobId: string;
  organisationId: string;
  requestedByUserId: string;
  status: 'READY' | 'FAILED';
  rowCount: number | null;
  downloadUrl: string | null;
  errorMessage: string | null;
  completedAt: string;
}

export type ClaimRealtimeEventName =
  | 'claim:created'
  | 'claim:updated'
  | 'claim:extraction_completed';

export interface ClaimEventRoutingOptions {
  assessmentCycle?: number;
  extraTargetUserIds?: string[];
}

interface UserIdRow extends RowDataPacket {
  user_id: string;
}

let socketIoServer: SocketIOServer | null = null;
let redisEmitterClient: Redis | null = null;
let redisEmitter: Emitter | null = null;

export function setSocketIoServer(io: SocketIOServer | null): void {
  socketIoServer = io;
}

export function getSocketIoServer(): SocketIOServer | null {
  return socketIoServer;
}

function getEmitter(): SocketIOServer | Emitter {
  if (socketIoServer) {
    return socketIoServer;
  }
  if (!redisEmitter) {
    const env = getEnv();
    redisEmitterClient = new Redis(env.REDIS_URL, {
      maxRetriesPerRequest: 2,
      connectTimeout: 2000,
      retryStrategy: (times: number) => Math.min(times * 200, 2000),
    });
    redisEmitterClient.on('error', (err) => {
      getLogger().error(
        { err, event: 'realtime.redis_emitter_error' },
        'Realtime Redis emitter error',
      );
    });
    redisEmitter = new Emitter(redisEmitterClient);
  }
  return redisEmitter;
}

export async function closeRealtimeEmitter(): Promise<void> {
  redisEmitter = null;
  if (redisEmitterClient) {
    const client = redisEmitterClient;
    redisEmitterClient = null;
    try {
      await client.quit();
    } catch {
      client.disconnect();
    }
  }
}

export function staffRoom(organisationId: string): string {
  return `org:${organisationId}:staff`;
}

export function allAdjustersRoom(organisationId: string): string {
  return `org:${organisationId}:all_adjusters`;
}

export function userRoom(userId: string): string {
  return `user:${userId}`;
}

export function claimRoom(claimId: string): string {
  return `claim:${claimId}`;
}

async function resolveTargetUserIdsForClaim(
  organisationId: string,
  claimId: string,
  assessmentCycle?: number,
): Promise<string[]> {
  try {
    const pool = getDbPool();
    const userIds = new Set<string>();

    const [deciderRows] = await pool.execute<UserIdRow[]>(
      `SELECT user_id
       FROM claim_decider_history
       WHERE organisation_id = ? AND claim_id = ?`,
      [organisationId, claimId],
    );
    for (const row of deciderRows) {
      userIds.add(row.user_id);
    }

    if (assessmentCycle !== undefined && assessmentCycle > 0) {
      const [assignedRows] = await pool.execute<UserIdRow[]>(
        `SELECT user_id
         FROM claim_approver_assignments
         WHERE organisation_id = ? AND claim_id = ? AND assessment_cycle = ?`,
        [organisationId, claimId, assessmentCycle],
      );
      for (const row of assignedRows) {
        userIds.add(row.user_id);
      }
    }

    return Array.from(userIds);
  } catch {
    return [];
  }
}

/**
 * Emits a DOB-free claim event strictly to authorized role-scoped rooms across all API instances.
 * - `claim:created`: `org:{orgId}:staff` only.
 * - `claim:extraction_completed`: `org:{orgId}:staff` + `claim:{claimId}`.
 * - `claim:updated`: `org:{orgId}:staff` + `claim:{claimId}` +
 *     `org:{orgId}:all_adjusters` ONLY when status === 'IN_ASSESSMENT' && approverGroupType === 'ALL_ADJUSTERS' +
 *     `user:{userId}` for assigned NAMED_USERS, decider history users, and any extraTargetUserIds.
 */
export async function emitClaimEvent(
  eventName: ClaimRealtimeEventName,
  payload: ClaimEventPayload,
  routing: ClaimEventRoutingOptions = {},
): Promise<void> {
  try {
    const rooms = new Set<string>();
    rooms.add(staffRoom(payload.organisationId));

    if (eventName === 'claim:extraction_completed') {
      rooms.add(claimRoom(payload.claimId));
    } else if (eventName === 'claim:updated') {
      rooms.add(claimRoom(payload.claimId));

      // Strict Adjuster room isolation (ARCHITECTURE.md §5, multi-tenant-security-review §3.6)
      if (payload.status === 'IN_ASSESSMENT' && payload.approverGroupType === 'ALL_ADJUSTERS') {
        rooms.add(allAdjustersRoom(payload.organisationId));
      }

      const dbTargetUsers = await resolveTargetUserIdsForClaim(
        payload.organisationId,
        payload.claimId,
        routing.assessmentCycle,
      );
      for (const uid of dbTargetUsers) {
        rooms.add(userRoom(uid));
      }
      for (const uid of routing.extraTargetUserIds ?? []) {
        rooms.add(userRoom(uid));
      }
    }

    const targetRooms = Array.from(rooms);
    if (targetRooms.length === 0) return;

    const emitter = getEmitter();
    emitter.to(targetRooms).emit(eventName, payload);
  } catch (err) {
    getLogger().error(
      { err, event: 'realtime.emit_failed', eventName, claimId: payload.claimId },
      'Failed to emit realtime claim event',
    );
  }
}

export function emitClaimPresenceUpdated(claimId: string, viewers: ClaimActiveViewerDto[]): void {
  try {
    const emitter = getEmitter();
    const payload: ClaimPresenceEventPayload = { claimId, viewers };
    emitter.to(claimRoom(claimId)).emit('claim:presence_updated', payload);
  } catch (err) {
    getLogger().error(
      { err, event: 'realtime.emit_failed', eventName: 'claim:presence_updated', claimId },
      'Failed to emit realtime claim presence update',
    );
  }
}

/**
 * Emits `export:ready` strictly to the requesting user's private room `user:{userId}`.
 */
export function emitExportReady(payload: ExportReadyEventPayload): void {
  try {
    const emitter = getEmitter();
    emitter.to(userRoom(payload.requestedByUserId)).emit('export:ready', payload);
  } catch (err) {
    getLogger().error(
      { err, event: 'realtime.emit_failed', eventName: 'export:ready', exportJobId: payload.exportJobId },
      'Failed to emit realtime export ready event',
    );
  }
}
