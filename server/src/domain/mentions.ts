import type { UserRole } from './enums.js';

export interface ActiveOrgUserForMention {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
}

export interface ClaimCommentMentionDto {
  userId: string;
  fullName: string;
  email: string;
  role: UserRole;
}

export interface ExcludedMentionDto {
  userId: string;
  fullName: string;
  email: string;
  role: UserRole;
  reason: 'NO_CLAIM_VISIBILITY';
}

export interface MentionableUserDto {
  id: string;
  fullName: string;
  email: string;
  role: UserRole;
  canViewClaim: boolean;
}

const EMAIL_MENTION_RE = /(?:^|[\s([{"'])@([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})(?=$|[\s.,;:!?)\]}"'])/g;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Deterministically extracts mentioned user IDs from comment text using:
 * 1. Explicit `@email` tokens (case-insensitive exact match against active org users).
 * 2. `@Full Name` tokens (case-insensitive, longest full name first, with clean leading/trailing boundaries).
 *
 * Returns deduplicated matched user IDs in deterministic order.
 */
export function extractMentionedUsersFromText(
  body: string,
  activeOrgUsers: ReadonlyArray<ActiveOrgUserForMention>,
): string[] {
  if (!body || !body.includes('@') || activeOrgUsers.length === 0) {
    return [];
  }

  const matchedIds = new Set<string>();

  // 1. Match @email tokens
  const emailMap = new Map<string, string>();
  for (const u of activeOrgUsers) {
    emailMap.set(u.email.toLowerCase(), u.id);
  }

  EMAIL_MENTION_RE.lastIndex = 0;
  let emailMatch: RegExpExecArray | null;
  while ((emailMatch = EMAIL_MENTION_RE.exec(body)) !== null) {
    const candidateEmail = emailMatch[1]?.toLowerCase();
    if (candidateEmail) {
      const uid = emailMap.get(candidateEmail);
      if (uid) {
        matchedIds.add(uid);
      }
    }
  }

  // 2. Match @Full Name tokens (longest names first so "Sarah Bennett" matches cleanly before shorter prefixes)
  const usersByNameLen = [...activeOrgUsers]
    .filter((u) => u.fullName.trim().length > 0)
    .sort((a, b) => b.fullName.trim().length - a.fullName.trim().length || a.id.localeCompare(b.id));

  // Track character ranges already matched by longer @Full Name mentions so shorter names don't falsely overlap
  const consumed = new Array<boolean>(body.length).fill(false);

  for (const u of usersByNameLen) {
    const name = u.fullName.trim();
    const re = new RegExp(
      `(^|[\\s([{"'])@${escapeRegExp(name)}(?=$|[\\s.,;:!?)\\]}"'])`,
      'gi',
    );
    let m: RegExpExecArray | null;
    while ((m = re.exec(body)) !== null) {
      const prefixLen = m[1]?.length ?? 0;
      const start = m.index + prefixLen;
      const end = start + 1 + name.length;
      let overlaps = false;
      for (let i = start; i < end; i++) {
        if (consumed[i]) {
          overlaps = true;
          break;
        }
      }
      if (!overlaps) {
        for (let i = start; i < end; i++) {
          consumed[i] = true;
        }
        matchedIds.add(u.id);
      }
    }
  }

  return Array.from(matchedIds);
}
