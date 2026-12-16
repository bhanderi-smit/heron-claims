/**
 * Business-day acknowledgement deadline calculator (E6, ARCHITECTURE.md §5).
 *
 * Rules:
 * 1. Convert receivedAt (UTC) to local calendar date D0 in orgTimezone (IANA).
 * 2. Weekend roll: Saturday -> Monday (+2d), Sunday -> Monday (+1d), Mon–Fri -> D0.
 * 3. Add N (1..60) Mon–Fri business days after D_eff (no public holiday table) -> D_due.
 * 4. Deadline is 23:59:59.999 wall-clock time on D_due in orgTimezone, converted to exact UTC.
 */

export interface LocalDateParts {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
}

interface LocalDateTimeParts extends LocalDateParts {
  hour: number; // 0..23
  minute: number; // 0..59
  second: number; // 0..59
}

function getLocalDateTimeParts(date: Date, timeZone: string): LocalDateTimeParts {
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  });
  const parts = formatter.formatToParts(date);
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;

  for (const part of parts) {
    if (part.type === 'year') year = Number(part.value);
    else if (part.type === 'month') month = Number(part.value);
    else if (part.type === 'day') day = Number(part.value);
    else if (part.type === 'hour') hour = Number(part.value) % 24;
    else if (part.type === 'minute') minute = Number(part.value);
    else if (part.type === 'second') second = Number(part.value);
  }

  return { year, month, day, hour, minute, second };
}

export function getLocalDateParts(date: Date, timeZone: string): LocalDateParts {
  const { year, month, day } = getLocalDateTimeParts(date, timeZone);
  return { year, month, day };
}

/**
 * Formats the local calendar date (YYYY-MM-DD) for `now` in `timeZone`.
 */
export function getLocalTodayIso(timeZone: string, now: Date = new Date()): string {
  const { year, month, day } = getLocalDateParts(now, timeZone);
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

/**
 * Computes exact UTC start (00:00:00.000 local) and end (23:59:59.999 local)
 * timestamps for a YYYY-MM-DD calendar date in `timeZone` (DST-safe, no MySQL CONVERT_TZ).
 */
export function getLocalDayBoundsUtc(
  dateStr: string,
  timeZone: string,
): { startUtc: Date; endUtc: Date } {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!match) {
    throw new RangeError(`Expected YYYY-MM-DD date string, received: "${dateStr}"`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);

  return {
    startUtc: localWallClockToUtc(year, month, day, 0, 0, 0, 0, timeZone),
    endUtc: localWallClockToUtc(year, month, day, 23, 59, 59, 999, timeZone),
  };
}

/**
 * Converts a local wall-clock timestamp in an IANA timezone to the exact UTC Date,
 * converging across DST spring-forward and fall-back transitions without external date libs.
 */
export function localWallClockToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  millisecond: number,
  timeZone: string,
): Date {
  const targetLocalMs = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  let guessMs = targetLocalMs;

  for (let i = 0; i < 4; i++) {
    const obs = getLocalDateTimeParts(new Date(guessMs), timeZone);
    const observedLocalMs = Date.UTC(
      obs.year,
      obs.month - 1,
      obs.day,
      obs.hour,
      obs.minute,
      obs.second,
      millisecond,
    );
    const offsetMs = observedLocalMs - guessMs;
    const nextGuessMs = targetLocalMs - offsetMs;
    if (nextGuessMs === guessMs) {
      break;
    }
    guessMs = nextGuessMs;
  }

  return new Date(guessMs);
}

/**
 * Calculates the UTC acknowledgement deadline for a claim received at `receivedAt`
 * in an organisation configured with `orgTimezone` and `businessDays` (1..60).
 */
export function calculateAcknowledgementDeadline(
  receivedAt: Date,
  orgTimezone: string,
  businessDays: number,
): Date {
  if (!Number.isInteger(businessDays) || businessDays < 1 || businessDays > 60) {
    throw new RangeError(`businessDays must be an integer between 1 and 60 (received: ${businessDays})`);
  }

  const d0 = getLocalDateParts(receivedAt, orgTimezone);
  const cursor = new Date(Date.UTC(d0.year, d0.month - 1, d0.day));

  // Weekend roll: Sat (6) -> Mon (+2d), Sun (0) -> Mon (+1d)
  const dow = cursor.getUTCDay();
  if (dow === 6) {
    cursor.setUTCDate(cursor.getUTCDate() + 2);
  } else if (dow === 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }

  // Advance N Mon–Fri business days
  let remaining = businessDays;
  while (remaining > 0) {
    cursor.setUTCDate(cursor.getUTCDate() + 1);
    const currentDow = cursor.getUTCDay();
    if (currentDow >= 1 && currentDow <= 5) {
      remaining--;
    }
  }

  return localWallClockToUtc(
    cursor.getUTCFullYear(),
    cursor.getUTCMonth() + 1,
    cursor.getUTCDate(),
    23,
    59,
    59,
    999,
    orgTimezone,
  );
}
