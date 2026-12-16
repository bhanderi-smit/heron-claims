import type { Pool, PoolConnection } from 'mysql2/promise';
import type { ActorType, AuditEntityType } from '../../domain/enums.js';
import { generateUuidV7 } from '../../domain/uuid.js';

export interface AuditLogInput {
  organisationId: string;
  entityType: AuditEntityType;
  entityId: string;
  action: string;
  actorType: ActorType;
  actorUserId?: string | null;
  actorApiKeyId?: string | null;
  changes: Record<string, unknown>;
}

export async function writeAuditLog(
  executor: Pool | PoolConnection,
  input: AuditLogInput,
): Promise<string> {
  const id = generateUuidV7();
  const now = new Date();

  await executor.execute(
    `INSERT INTO audit_logs (
       id, organisation_id, entity_type, entity_id, action,
       actor_type, actor_user_id, actor_api_key_id, changes_json, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      id,
      input.organisationId,
      input.entityType,
      input.entityId,
      input.action,
      input.actorType,
      input.actorUserId ?? null,
      input.actorApiKeyId ?? null,
      JSON.stringify(input.changes),
      now,
    ],
  );

  return id;
}
