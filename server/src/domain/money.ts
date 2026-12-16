// Exact minor-unit money helpers for MySQL DECIMAL(12,2) columns.
// Max DECIMAL(12,2) = 9,999,999,999.99 -> 999,999,999,999 minor units (well inside Number.MAX_SAFE_INTEGER).
export const MAX_DECIMAL_12_2_MINOR_UNITS = 999_999_999_999;
export const MIN_DECIMAL_12_2_MINOR_UNITS = -999_999_999_999;

const MONEY_STRING_REGEX = /^(-)?(\d+)(?:\.(\d{1,2}))?$/;

function assertSafeMinorUnits(minorUnits: number): void {
  if (!Number.isSafeInteger(minorUnits)) {
    throw new RangeError(`Minor units must be a safe integer, received: ${String(minorUnits)}`);
  }
  if (minorUnits > MAX_DECIMAL_12_2_MINOR_UNITS || minorUnits < MIN_DECIMAL_12_2_MINOR_UNITS) {
    throw new RangeError(`Minor units out of DECIMAL(12,2) bounds: ${minorUnits}`);
  }
}

/**
 * Converts a decimal string (e.g. "18450.00") or finite number (e.g. 18450)
 * into exact integer minor units (e.g. 1845000) without IEEE-754 multiplication drift.
 */
export function toMinorUnits(value: string | number): number {
  let raw: string;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError(`Money amount must be finite, received: ${String(value)}`);
    }
    raw = value.toString();
    if (raw.includes('e') || raw.includes('E')) {
      throw new RangeError(`Scientific notation is not supported for money values: ${raw}`);
    }
  } else {
    raw = value.trim();
  }

  const match = MONEY_STRING_REGEX.exec(raw);
  if (!match) {
    throw new Error(`Invalid money amount format (expected up to 2 decimal places): "${raw}"`);
  }

  const negative = match[1] === '-';
  const wholePart = match[2]!;
  const fracPart = (match[3] ?? '').padEnd(2, '0');

  const wholeNum = Number(wholePart);
  const fracNum = Number(fracPart);
  if (!Number.isSafeInteger(wholeNum)) {
    throw new RangeError(`Money amount exceeds safe integer bounds: "${raw}"`);
  }

  const absMinor = wholeNum * 100 + fracNum;
  const signedMinor = negative && absMinor !== 0 ? -absMinor : absMinor;
  assertSafeMinorUnits(signedMinor);
  return signedMinor;
}

/**
 * Formats integer minor units (e.g. 1845000) into a fixed 2-decimal string ("18450.00").
 */
export function fromMinorUnits(minorUnits: number): string {
  assertSafeMinorUnits(minorUnits);
  const negative = minorUnits < 0;
  const abs = Math.abs(minorUnits);
  const whole = Math.floor(abs / 100);
  const frac = String(abs % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${frac}`;
}

export function addMinorUnits(a: number, b: number): number {
  assertSafeMinorUnits(a);
  assertSafeMinorUnits(b);
  const sum = a + b;
  assertSafeMinorUnits(sum);
  return sum;
}

export function subtractMinorUnits(a: number, b: number): number {
  assertSafeMinorUnits(a);
  assertSafeMinorUnits(b);
  const diff = a - b;
  assertSafeMinorUnits(diff);
  return diff;
}

/**
 * Domain rule (Req 7, E3, E10): amountPayable = max(0, settlementAmount - excessSnapshot).
 */
export function calculateAmountPayable(settlementMinor: number, excessMinor: number): number {
  assertSafeMinorUnits(settlementMinor);
  assertSafeMinorUnits(excessMinor);
  if (settlementMinor < 0 || excessMinor < 0) {
    throw new RangeError('Settlement and excess amounts must be non-negative');
  }
  return Math.max(0, settlementMinor - excessMinor);
}

/**
 * Domain rule (E10): payment amount must be strictly > 0.
 */
export function isValidPositivePayment(amountMinor: number): boolean {
  return (
    Number.isSafeInteger(amountMinor) &&
    amountMinor > 0 &&
    amountMinor <= MAX_DECIMAL_12_2_MINOR_UNITS
  );
}
