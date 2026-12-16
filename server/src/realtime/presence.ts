import type { ClaimActiveViewerDto } from '../domain/claimDto.js';
import type { UserRole } from '../domain/enums.js';
import { getRedisClient } from '../infra/redis.js';

export const PRESENCE_TTL_SECONDS = 45;

export interface PresenceEntry {
  userId: string;
  fullName: string;
  role: UserRole;
}

export function presenceRedisKey(claimId: string): string {
  return `presence:claim:${claimId}`;
}

function deduplicateViewers(rawMap: Record<string, string>): ClaimActiveViewerDto[] {
  const byUserId = new Map<string, ClaimActiveViewerDto>();

  for (const raw of Object.values(rawMap)) {
    try {
      const parsed = JSON.parse(raw) as Partial<PresenceEntry>;
      if (
        typeof parsed.userId === 'string' &&
        typeof parsed.fullName === 'string' &&
        (parsed.role === 'HANDLER' || parsed.role === 'ADJUSTER' || parsed.role === 'ADMIN')
      ) {
        if (!byUserId.has(parsed.userId)) {
          byUserId.set(parsed.userId, {
            userId: parsed.userId,
            fullName: parsed.fullName,
            role: parsed.role,
          });
        }
      }
    } catch {
      // Ignore malformed hash entries
    }
  }

  return Array.from(byUserId.values()).sort((a, b) => {
    const nameCmp = a.fullName.localeCompare(b.fullName);
    return nameCmp !== 0 ? nameCmp : a.userId.localeCompare(b.userId);
  });
}

/**
 * Adds or refreshes a socket's presence in Redis `presence:claim:{claimId}` (45s TTL)
 * and returns deduplicated active viewers by userId.
 */
export async function addOrRefreshPresence(
  claimId: string,
  socketId: string,
  entry: PresenceEntry,
): Promise<ClaimActiveViewerDto[]> {
  const redis = getRedisClient();
  const key = presenceRedisKey(claimId);
  const serialized = JSON.stringify({
    userId: entry.userId,
    fullName: entry.fullName,
    role: entry.role,
  });

  await redis
    .multi()
    .hset(key, socketId, serialized)
    .expire(key, PRESENCE_TTL_SECONDS)
    .exec();

  const rawMap = await redis.hgetall(key);
  return deduplicateViewers(rawMap);
}

/**
 * Immediately removes a socket's presence entry via HDEL on claim:leave or disconnect
 * and returns the remaining deduplicated active viewers.
 */
export async function removePresence(
  claimId: string,
  socketId: string,
): Promise<ClaimActiveViewerDto[]> {
  const redis = getRedisClient();
  const key = presenceRedisKey(claimId);

  await redis.hdel(key, socketId);
  const rawMap = await redis.hgetall(key);
  return deduplicateViewers(rawMap);
}

/**
 * Reads active viewers for a claim from Redis (used by GET /api/v1/claims/:id).
 * Fails open to [] if Redis is transiently unreachable.
 */
export async function getActiveViewers(claimId: string): Promise<ClaimActiveViewerDto[]> {
  try {
    const redis = getRedisClient();
    const rawMap = await redis.hgetall(presenceRedisKey(claimId));
    return deduplicateViewers(rawMap);
  } catch {
    return [];
  }
}
