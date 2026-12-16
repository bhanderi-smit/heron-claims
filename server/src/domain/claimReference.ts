import crypto from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKLMNPQRSTUVWXYZ';

/**
 * Generates a race-safe claim reference: CLM-YYYYMMDD-<6 random uppercase chars>.
 * Never uses COUNT(*) + 1; callers still retry on ER_DUP_ENTRY for idx_claims_org_ref.
 */
export function generateClaimReference(now: Date = new Date()): string {
  const year = now.getUTCFullYear();
  const month = String(now.getUTCMonth() + 1).padStart(2, '0');
  const day = String(now.getUTCDate()).padStart(2, '0');

  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += ALPHABET[bytes[i]! % ALPHABET.length];
  }

  return `CLM-${year}${month}${day}-${suffix}`;
}
