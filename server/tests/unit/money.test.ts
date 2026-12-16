import { describe, expect, it } from 'vitest';
import {
  addMinorUnits,
  calculateAmountPayable,
  fromMinorUnits,
  isValidPositivePayment,
  subtractMinorUnits,
  toMinorUnits,
} from '../../src/domain/money.js';
import { nonNegativeMoneySchema, positiveMoneySchema } from '../../src/domain/schemas.js';

describe('Minor-unit money arithmetic', () => {
  it('converts DECIMAL(12,2) strings and numbers cleanly to/from minor units', () => {
    expect(toMinorUnits('18450.00')).toBe(1_845_000);
    expect(fromMinorUnits(1_845_000)).toBe('18450.00');

    expect(toMinorUnits('0.05')).toBe(5);
    expect(fromMinorUnits(5)).toBe('0.05');

    expect(toMinorUnits('0')).toBe(0);
    expect(toMinorUnits(0)).toBe(0);
    expect(fromMinorUnits(0)).toBe('0.00');

    expect(toMinorUnits('785.4')).toBe(78_540);
    expect(fromMinorUnits(78_540)).toBe('785.40');

    expect(toMinorUnits('-2.50')).toBe(-250);
    expect(fromMinorUnits(-250)).toBe('-2.50');
  });

  it('avoids IEEE-754 floating-point drift on classic decimal edge cases', () => {
    expect(fromMinorUnits(addMinorUnits(toMinorUnits('19.99'), toMinorUnits('0.01')))).toBe('20.00');
    expect(fromMinorUnits(addMinorUnits(toMinorUnits('0.10'), toMinorUnits('0.20')))).toBe('0.30');
    expect(fromMinorUnits(subtractMinorUnits(toMinorUnits('18450.00'), toMinorUnits('250.00')))).toBe('18200.00');
    expect(toMinorUnits(19.99)).toBe(1999);
    expect(toMinorUnits(115.8)).toBe(11580);
  });

  it('calculates amountPayable = max(0, settlement - excess)', () => {
    expect(calculateAmountPayable(toMinorUnits('2145.00'), toMinorUnits('250.00'))).toBe(189_500);
    expect(calculateAmountPayable(toMinorUnits('200.00'), toMinorUnits('250.00'))).toBe(0);
    expect(calculateAmountPayable(toMinorUnits('250.00'), toMinorUnits('250.00'))).toBe(0);
    expect(calculateAmountPayable(0, toMinorUnits('100.00'))).toBe(0);
  });

  it('enforces strictly positive payment bounds', () => {
    expect(isValidPositivePayment(1)).toBe(true);
    expect(isValidPositivePayment(toMinorUnits('400.00'))).toBe(true);
    expect(isValidPositivePayment(0)).toBe(false);
    expect(isValidPositivePayment(-100)).toBe(false);
    expect(isValidPositivePayment(1.5)).toBe(false);
  });

  it('rejects malformed, 3-decimal, non-finite, or out-of-bounds values', () => {
    expect(() => toMinorUnits('10.123')).toThrow();
    expect(() => toMinorUnits('1,320.00')).toThrow();
    expect(() => toMinorUnits('abc')).toThrow();
    expect(() => toMinorUnits(Number.NaN)).toThrow();
    expect(() => toMinorUnits(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => toMinorUnits('10000000000.00')).toThrow();
  });

  it('validates and normalizes via Zod money schemas', () => {
    expect(nonNegativeMoneySchema.parse('0')).toBe('0.00');
    expect(nonNegativeMoneySchema.parse(18450)).toBe('18450.00');
    expect(nonNegativeMoneySchema.safeParse('-0.01').success).toBe(false);

    expect(positiveMoneySchema.parse('0.01')).toBe('0.01');
    expect(positiveMoneySchema.safeParse('0.00').success).toBe(false);
  });
});
