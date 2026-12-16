import { describe, expect, it } from 'vitest';
import {
  escapeCsvCell,
  formatClaimCsvLine,
  getClaimCsvHeaders,
  includePolicyholderDobInCsv,
} from '../../src/domain/csv.js';
import {
  buildOrgTimezoneMonthBuckets,
  decimalStringToBigIntMinorUnits,
  resolveReportDateRange,
  roundPercentage,
  sumDecimalStringsExact,
} from '../../src/domain/reports.js';

describe('M7.2 Unit — Org-Timezone Report Month Buckets, Exact Minor Units & Safe CSV Serializer', () => {
  it('computes DST-safe org-timezone UTC month boundaries for Europe/London across March & October transitions', () => {
    const buckets = buildOrgTimezoneMonthBuckets('2026-03-15', '2026-11-10', 'Europe/London');
    expect(buckets.map((b) => b.month)).toEqual([
      '2026-03',
      '2026-04',
      '2026-05',
      '2026-06',
      '2026-07',
      '2026-08',
      '2026-09',
      '2026-10',
      '2026-11',
    ]);

    // March 2026: starts GMT (UTC+0), ends BST (UTC+1, clocks spring forward Sun 29 Mar 2026)
    const mar = buckets[0]!;
    expect(mar.startDate).toBe('2026-03-15');
    expect(mar.endDate).toBe('2026-03-31');
    expect(mar.startUtc.toISOString()).toBe('2026-03-15T00:00:00.000Z');
    expect(mar.endUtc.toISOString()).toBe('2026-03-31T22:59:59.999Z');

    // April 2026: begins 00:00:00 BST = 2026-03-31T23:00:00.000Z (immediately after March end!)
    const apr = buckets[1]!;
    expect(apr.startUtc.toISOString()).toBe('2026-03-31T23:00:00.000Z');
    expect(apr.startUtc.getTime() - mar.endUtc.getTime()).toBe(1);

    // October 2026: starts BST (UTC+1), ends GMT (UTC+0, clocks fall back Sun 25 Oct 2026)
    const oct = buckets[7]!;
    expect(oct.startUtc.toISOString()).toBe('2026-09-30T23:00:00.000Z');
    expect(oct.endUtc.toISOString()).toBe('2026-10-31T23:59:59.999Z');
  });

  it('computes DST-safe org-timezone UTC month boundaries for America/New_York and leap years', () => {
    const nyBuckets = buildOrgTimezoneMonthBuckets('2026-05-01', '2026-06-30', 'America/New_York');
    expect(nyBuckets).toHaveLength(2);
    // EDT is UTC-4 in May/June
    expect(nyBuckets[0]!.startUtc.toISOString()).toBe('2026-05-01T04:00:00.000Z');
    expect(nyBuckets[0]!.endUtc.toISOString()).toBe('2026-06-01T03:59:59.999Z');
    expect(nyBuckets[1]!.startUtc.toISOString()).toBe('2026-06-01T04:00:00.000Z');

    // Leap year February 2024 has 29 days; 2026 has 28 days
    const leap = buildOrgTimezoneMonthBuckets('2024-02-01', '2024-02-29', 'UTC');
    expect(leap[0]!.endDate).toBe('2024-02-29');
    const nonLeap = buildOrgTimezoneMonthBuckets('2026-02-01', '2026-03-01', 'UTC');
    expect(nonLeap[0]!.endDate).toBe('2026-02-28');
  });

  it('resolves default 12-month range and rejects invalid or oversized (>60 months) ranges', () => {
    const resolved = resolveReportDateRange(
      undefined,
      undefined,
      'Europe/London',
      new Date('2026-12-16T12:00:00.000Z'),
    );
    expect(resolved.from).toBe('2026-01-01');
    expect(resolved.to).toBe('2026-12-16');
    expect(resolved.months).toHaveLength(12);

    expect(() => buildOrgTimezoneMonthBuckets('2026-05-01', '2026-04-01', 'UTC')).toThrow(
      /on or before/i,
    );
    expect(() => buildOrgTimezoneMonthBuckets('2020-01-01', '2026-12-31', 'UTC')).toThrow(
      /more than 60/,
    );
  });

  it('sums arbitrary-precision SQL DECIMAL strings in exact BigInt minor units without float drift', () => {
    expect(decimalStringToBigIntMinorUnits('0.10') + decimalStringToBigIntMinorUnits('0.20')).toBe(
      30n,
    );
    expect(sumDecimalStringsExact(['0.10', '0.20', '999999999.99', '123456789.45'])).toBe(
      '1123456789.74',
    );
    expect(roundPercentage(5, 6)).toBe(83.33);
    expect(roundPercentage(0, 0)).toBeNull();
  });

  it('enforces Handler DOB column omission, RFC 4180 quoting, single-line normalization, and formula safety', () => {
    expect(includePolicyholderDobInCsv('HANDLER')).toBe(false);
    expect(includePolicyholderDobInCsv('ADJUSTER')).toBe(true);
    expect(includePolicyholderDobInCsv('ADMIN')).toBe(true);

    const handlerHeaders = getClaimCsvHeaders('HANDLER');
    const adminHeaders = getClaimCsvHeaders('ADMIN');
    expect(handlerHeaders).not.toContain('policyholder_dob');
    expect(adminHeaders).toContain('policyholder_dob');
    expect(adminHeaders.length).toBe(handlerHeaders.length + 1);

    // Embedded newlines become spaces so wc -l === rowCount + 1; commas & quotes follow RFC 4180
    expect(escapeCsvCell('Line 1\r\nLine 2, "quoted"')).toBe('"Line 1 Line 2, ""quoted"""');
    // Formula prefixes neutralized; negative decimals preserved
    expect(escapeCsvCell('=CMD()')).toBe("'=CMD()");
    expect(escapeCsvCell('+1+1')).toBe("'+1+1");
    expect(escapeCsvCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvCell('-cmd')).toBe("'-cmd");
    expect(escapeCsvCell('-125.50')).toBe('-125.50');

    const sampleRow = {
      claimReference: 'CLM-20261216-ABC123',
      externalReference: null,
      status: 'APPROVED',
      priority: 'HIGH',
      receivedAt: '2026-12-01T10:00:00.000Z',
      acknowledgementDeadlineAt: '2026-12-08T23:59:59.999Z',
      acknowledgedAt: '2026-12-02T09:00:00.000Z',
      policyNumber: 'HH-3318402',
      policyholderName: 'Helen Marsh',
      policyholderDob: '1978-06-14',
      coverType: 'HOME',
      incidentDate: '2026-11-22',
      typeOfLoss: 'WATER_DAMAGE',
      amountClaimed: '2145.00',
      settlementAmount: '2145.00',
      excessSnapshot: '250.00',
      amountPayable: '1895.00',
      totalPaid: '0.00',
      approvedAt: '2026-12-05T14:00:00.000Z',
      settledAt: null,
      extractionStatus: 'COMPLETED',
      matchedRuleName: 'Default: 1 Adjuster (Normal)',
      deniedReason: null,
      description: 'Water leak\nunder kitchen sink, "severe"',
    };

    const handlerLine = formatClaimCsvLine(sampleRow, 'HANDLER');
    const adminLine = formatClaimCsvLine(sampleRow, 'ADMIN');

    expect(handlerLine).not.toContain('1978-06-14');
    expect(adminLine).toContain('1978-06-14');
    // Strictly one newline at end of row
    expect(handlerLine.split('\n')).toHaveLength(2);
    expect(handlerLine.endsWith('\n')).toBe(true);
  });
});
