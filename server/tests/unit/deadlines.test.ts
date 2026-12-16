import { describe, expect, it } from 'vitest';
import {
  calculateAcknowledgementDeadline,
  localWallClockToUtc,
} from '../../src/domain/deadlines.js';

describe('M4.3 Unit — Business-Day Acknowledgement Deadline Calculator (E6)', () => {
  it('computes weekday receipt + N business days (worked example: Wed 2026-12-16 + 5 -> Wed 2026-12-23)', () => {
    const received = new Date('2026-12-16T10:15:00.000Z'); // Wed in Europe/London (GMT, UTC+0)
    const deadline = calculateAcknowledgementDeadline(received, 'Europe/London', 5);
    expect(deadline.toISOString()).toBe('2026-12-23T23:59:59.999Z');
  });

  it('rolls Saturday and Sunday receipts to Monday before adding N business days (no public-holiday skip)', () => {
    // Saturday 2026-12-19 -> rolls to Mon 2026-12-21 + 5 Mon–Fri days -> Mon 2026-12-28 23:59:59.999Z
    const saturday = new Date('2026-12-19T14:00:00.000Z');
    const sunday = new Date('2026-12-20T09:00:00.000Z');
    const monday = new Date('2026-12-21T08:00:00.000Z');

    expect(calculateAcknowledgementDeadline(saturday, 'Europe/London', 5).toISOString()).toBe(
      '2026-12-28T23:59:59.999Z',
    );
    expect(calculateAcknowledgementDeadline(sunday, 'Europe/London', 5).toISOString()).toBe(
      '2026-12-28T23:59:59.999Z',
    );
    expect(calculateAcknowledgementDeadline(monday, 'Europe/London', 5).toISOString()).toBe(
      '2026-12-28T23:59:59.999Z',
    );
  });

  it('respects org.timezone local midnight crossover for late-evening UTC receipts', () => {
    // 2026-12-16T23:30:00Z is Wed 2026-12-16 in Europe/London (UTC+0) -> due Wed 2026-12-23 23:59:59.999Z
    // but Thu 2026-12-17 00:30 in Europe/Berlin (UTC+1) -> due Thu 2026-12-24 23:59:59.999 CET = 22:59:59.999Z
    const lateUtc = new Date('2026-12-16T23:30:00.000Z');

    expect(calculateAcknowledgementDeadline(lateUtc, 'Europe/London', 5).toISOString()).toBe(
      '2026-12-23T23:59:59.999Z',
    );
    expect(calculateAcknowledgementDeadline(lateUtc, 'Europe/Berlin', 5).toISOString()).toBe(
      '2026-12-24T22:59:59.999Z',
    );
  });

  it('handles Europe/London and America/New_York DST spring-forward and fall-back transitions accurately', () => {
    // Europe/London spring forward: Sun 2026-03-29 (GMT UTC+0 -> BST UTC+1)
    // Fri 2026-03-27 + 1 business day = Mon 2026-03-30 23:59:59.999 BST (UTC+1) = 2026-03-30T22:59:59.999Z
    expect(
      calculateAcknowledgementDeadline(
        new Date('2026-03-27T12:00:00.000Z'),
        'Europe/London',
        1,
      ).toISOString(),
    ).toBe('2026-03-30T22:59:59.999Z');

    // Europe/London fall back: Sun 2026-10-25 (BST UTC+1 -> GMT UTC+0)
    // Fri 2026-10-23 + 1 business day = Mon 2026-10-26 23:59:59.999 GMT (UTC+0) = 2026-10-26T23:59:59.999Z
    expect(
      calculateAcknowledgementDeadline(
        new Date('2026-10-23T12:00:00.000Z'),
        'Europe/London',
        1,
      ).toISOString(),
    ).toBe('2026-10-26T23:59:59.999Z');

    // America/New_York spring forward: Sun 2026-03-08 (EST UTC-5 -> EDT UTC-4)
    // Fri 2026-03-06 15:00Z (10:00 EST) + 1 business day = Mon 2026-03-09 23:59:59.999 EDT (UTC-4) = 2026-03-10T03:59:59.999Z
    expect(
      calculateAcknowledgementDeadline(
        new Date('2026-03-06T15:00:00.000Z'),
        'America/New_York',
        1,
      ).toISOString(),
    ).toBe('2026-03-10T03:59:59.999Z');

    // America/New_York fall back: Sun 2026-11-01 (EDT UTC-4 -> EST UTC-5)
    // Fri 2026-10-30 15:00Z (11:00 EDT) + 1 business day = Mon 2026-11-02 23:59:59.999 EST (UTC-5) = 2026-11-03T04:59:59.999Z
    expect(
      calculateAcknowledgementDeadline(
        new Date('2026-10-30T15:00:00.000Z'),
        'America/New_York',
        1,
      ).toISOString(),
    ).toBe('2026-11-03T04:59:59.999Z');

    // Direct DST-day wall-clock check
    expect(localWallClockToUtc(2026, 3, 29, 23, 59, 59, 999, 'Europe/London').toISOString()).toBe(
      '2026-03-29T22:59:59.999Z',
    );
    expect(localWallClockToUtc(2026, 10, 25, 23, 59, 59, 999, 'Europe/London').toISOString()).toBe(
      '2026-10-25T23:59:59.999Z',
    );
  });

  it('supports custom business day bounds (1..60) and rejects out-of-range values', () => {
    // Mon 2026-01-05 + 60 business days (12 exact work weeks) -> Mon 2026-03-30 (BST UTC+1 in Europe/London)
    expect(
      calculateAcknowledgementDeadline(
        new Date('2026-01-05T10:00:00.000Z'),
        'Europe/London',
        60,
      ).toISOString(),
    ).toBe('2026-03-30T22:59:59.999Z');

    expect(() => calculateAcknowledgementDeadline(new Date(), 'Europe/London', 0)).toThrow(RangeError);
    expect(() => calculateAcknowledgementDeadline(new Date(), 'Europe/London', 61)).toThrow(RangeError);
  });
});
