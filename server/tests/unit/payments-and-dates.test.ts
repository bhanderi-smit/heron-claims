import { describe, expect, it } from 'vitest';
import { getLocalDayBoundsUtc, getLocalTodayIso } from '../../src/domain/deadlines.js';
import {
  listClaimsQuerySchema,
  recordPaymentSchema,
  settleClaimSchema,
} from '../../src/domain/schemas.js';

describe('M5.1 Unit — Local Date Bounds & Payment/List Schemas', () => {
  it('computes org-local today ISO string across timezone midnight boundaries', () => {
    // 2026-07-15 23:30:00Z is already 2026-07-16 in Europe/London (BST = UTC+1)
    // and still 2026-07-15 in America/New_York (EDT = UTC-4)
    const instant = new Date('2026-07-15T23:30:00.000Z');
    expect(getLocalTodayIso('UTC', instant)).toBe('2026-07-15');
    expect(getLocalTodayIso('Europe/London', instant)).toBe('2026-07-16');
    expect(getLocalTodayIso('America/New_York', instant)).toBe('2026-07-15');
  });

  it('computes DST-safe local day UTC bounds for Europe/London and America/New_York', () => {
    // UK BST spring-forward day: 2026-03-29 (00:00 GMT = 00:00Z, 23:59:59.999 BST = 22:59:59.999Z)
    const ukSpring = getLocalDayBoundsUtc('2026-03-29', 'Europe/London');
    expect(ukSpring.startUtc.toISOString()).toBe('2026-03-29T00:00:00.000Z');
    expect(ukSpring.endUtc.toISOString()).toBe('2026-03-29T22:59:59.999Z');

    // UK fall-back day: 2026-10-25 (00:00 BST = 2026-10-24T23:00:00.000Z, 23:59:59.999 GMT = 2026-10-25T23:59:59.999Z)
    const ukFall = getLocalDayBoundsUtc('2026-10-25', 'Europe/London');
    expect(ukFall.startUtc.toISOString()).toBe('2026-10-24T23:00:00.000Z');
    expect(ukFall.endUtc.toISOString()).toBe('2026-10-25T23:59:59.999Z');

    // US EDT summer day: 2026-07-15 (UTC-4)
    const nySummer = getLocalDayBoundsUtc('2026-07-15', 'America/New_York');
    expect(nySummer.startUtc.toISOString()).toBe('2026-07-15T04:00:00.000Z');
    expect(nySummer.endUtc.toISOString()).toBe('2026-07-16T03:59:59.999Z');
  });

  it('validates recordPaymentSchema and settleClaimSchema', () => {
    const valid = recordPaymentSchema.parse({
      expectedVersion: 3,
      amount: '250.5',
      paymentReference: '  BACS-001  ',
      paymentDate: '2026-12-10',
    });
    expect(valid).toEqual({
      expectedVersion: 3,
      amount: '250.50',
      paymentReference: 'BACS-001',
      paymentDate: '2026-12-10',
    });

    // Zero/negative decimals pass schema parsing so domain handler returns 422 INVALID_PAYMENT_AMOUNT
    const zeroParsed = recordPaymentSchema.parse({
      expectedVersion: 1,
      amount: '0',
      paymentReference: 'REF-ZERO',
    });
    expect(zeroParsed.amount).toBe('0.00');

    // More than 2 decimal places or empty reference rejected at validation layer
    expect(
      recordPaymentSchema.safeParse({
        expectedVersion: 1,
        amount: '10.123',
        paymentReference: 'REF-1',
      }).success,
    ).toBe(false);

    expect(
      recordPaymentSchema.safeParse({
        expectedVersion: 1,
        amount: '10.00',
        paymentReference: '   ',
      }).success,
    ).toBe(false);

    expect(settleClaimSchema.parse({ expectedVersion: 4 })).toEqual({ expectedVersion: 4 });
    expect(settleClaimSchema.safeParse({ expectedVersion: 0 }).success).toBe(false);
  });

  it('validates listClaimsQuerySchema date ranges and bounded pagination (page <= 100)', () => {
    const ok = listClaimsQuerySchema.parse({
      receivedFrom: '2026-11-01',
      receivedTo: '2026-12-16',
      page: '2',
      pageSize: '50',
    });
    expect(ok.receivedFrom).toBe('2026-11-01');
    expect(ok.receivedTo).toBe('2026-12-16');
    expect(ok.page).toBe(2);
    expect(ok.pageSize).toBe(50);

    // Rejects page > 100
    expect(listClaimsQuerySchema.safeParse({ page: '101' }).success).toBe(false);
    // Rejects pageSize > 100
    expect(listClaimsQuerySchema.safeParse({ pageSize: '101' }).success).toBe(false);
    // Rejects combining cursor and page
    expect(
      listClaimsQuerySchema.safeParse({ cursor: 'abc', page: '1' }).success,
    ).toBe(false);
    // Rejects inverted date range
    expect(
      listClaimsQuerySchema.safeParse({
        receivedFrom: '2026-12-16',
        receivedTo: '2026-12-01',
      }).success,
    ).toBe(false);
  });
});
