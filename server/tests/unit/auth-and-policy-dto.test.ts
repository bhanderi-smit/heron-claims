import { describe, expect, it } from 'vitest';
import { signAccessToken, verifyAccessToken } from '../../src/api/auth/jwt.js';
import { hashPassword, verifyPassword } from '../../src/api/auth/password.js';
import { decodeTimestampIdCursor, encodeTimestampIdCursor } from '../../src/domain/cursor.js';
import { DOB_MASKED_PLACEHOLDER, toPolicyDto, type PolicyRow } from '../../src/domain/policyDto.js';
import {
  dobDateSchema,
  ianaTimezoneSchema,
  updateOrganisationSchema,
  updatePolicySchema,
} from '../../src/domain/schemas.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';

describe('M2 Unit — Password, JWT, Schemas, Policy DTO & Cursor', () => {
  it('hashes and verifies passwords with bcrypt cost 10', async () => {
    const hash = await hashPassword('SuperSecret123!');
    expect(hash.startsWith('$2')).toBe(true);
    expect(await verifyPassword('SuperSecret123!', hash)).toBe(true);
    expect(await verifyPassword('WrongPassword!', hash)).toBe(false);
    expect(await verifyPassword('SuperSecret123!', null)).toBe(false);
  });

  it('signs and verifies HS256 JWT access tokens and rejects tampered tokens', () => {
    const userId = generateUuidV7();
    const orgId = generateUuidV7();
    const token = signAccessToken({ sub: userId, orgId, role: 'ADMIN' });

    const verified = verifyAccessToken(token);
    expect(verified).toEqual({ sub: userId, orgId, role: 'ADMIN' });

    const tampered = `${token.slice(0, -4)}xxxx`;
    expect(verifyAccessToken(tampered)).toBeNull();
    expect(verifyAccessToken('not-a-jwt')).toBeNull();
  });

  it('validates IANA timezones, real calendar DOB dates, and org SLA bounds (1..60)', () => {
    expect(ianaTimezoneSchema.safeParse('Europe/London').success).toBe(true);
    expect(ianaTimezoneSchema.safeParse('America/New_York').success).toBe(true);
    expect(ianaTimezoneSchema.safeParse('Mars/Olympus_Mons').success).toBe(false);

    expect(dobDateSchema.safeParse('1985-04-12').success).toBe(true);
    expect(dobDateSchema.safeParse('1985-02-30').success).toBe(false);
    expect(dobDateSchema.safeParse('2099-01-01').success).toBe(false);

    expect(updateOrganisationSchema.safeParse({ acknowledgementBusinessDays: 0 }).success).toBe(false);
    expect(updateOrganisationSchema.safeParse({ acknowledgementBusinessDays: 61 }).success).toBe(false);
    expect(updateOrganisationSchema.safeParse({ acknowledgementBusinessDays: 5 }).success).toBe(true);
  });

  it('normalizes omitted/null/masked policyholderDob on partial PATCH to undefined (E1)', () => {
    const omitted = updatePolicySchema.parse({ excessAmount: '300.00' });
    expect(omitted.policyholderDob).toBeUndefined();

    const withNull = updatePolicySchema.parse({ excessAmount: '300.00', policyholderDob: null });
    expect(withNull.policyholderDob).toBeUndefined();

    const withMasked = updatePolicySchema.parse({
      excessAmount: '300.00',
      policyholderDob: DOB_MASKED_PLACEHOLDER,
    });
    expect(withMasked.policyholderDob).toBeUndefined();

    const withValidDob = updatePolicySchema.parse({ policyholderDob: '1986-07-19' });
    expect(withValidDob.policyholderDob).toBe('1986-07-19');

    // Only masked placeholder with no other fields is rejected
    expect(updatePolicySchema.safeParse({ policyholderDob: DOB_MASKED_PLACEHOLDER }).success).toBe(false);
  });

  it('projects PolicyDto with DOB masked for HANDLER and visible for ADJUSTER/ADMIN (E1)', () => {
    const row: PolicyRow = {
      id: generateUuidV7(),
      organisation_id: generateUuidV7(),
      policy_number: 'HH-1000001',
      policyholder_name: 'Alice Example',
      policyholder_dob: '1985-04-12',
      cover_type: 'HOME',
      excess_amount: '250.00',
      created_by_user_id: generateUuidV7(),
      created_at: new Date('2026-12-16T10:00:00.000Z'),
      updated_at: new Date('2026-12-16T10:00:00.000Z'),
    };

    const handlerDto = toPolicyDto(row, 'HANDLER');
    expect(handlerDto.policyholderDob).toBeNull();
    expect(handlerDto.policyholderDobMasked).toBe(DOB_MASKED_PLACEHOLDER);
    expect(JSON.stringify(handlerDto)).not.toContain('1985-04-12');

    const adjusterDto = toPolicyDto(row, 'ADJUSTER');
    expect(adjusterDto.policyholderDob).toBe('1985-04-12');

    const adminDto = toPolicyDto(row, 'ADMIN');
    expect(adminDto.policyholderDob).toBe('1985-04-12');
  });

  it('encodes and decodes base64url keyset cursors safely', () => {
    const id = generateUuidV7();
    const ts = new Date('2026-12-16T12:34:56.789Z');
    const encoded = encodeTimestampIdCursor(ts, id);
    const decoded = decodeTimestampIdCursor(encoded);

    expect(decoded).not.toBeNull();
    expect(decoded?.id).toBe(id);
    expect(decoded?.timestamp.toISOString()).toBe('2026-12-16T12:34:56.789Z');
    expect(decodeTimestampIdCursor('invalid-cursor')).toBeNull();
  });
});
