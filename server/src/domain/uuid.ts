import { randomBytes } from 'node:crypto';

const UUID_V7_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

let lastTimestampMs = 0;
let subMsSeq = 0;

/**
 * Generates a strictly monotonic RFC 9562 UUIDv7 string (lowercase CHAR(36)).
 * Layout:
 *  - bits  0..47: 48-bit Unix timestamp in milliseconds (big-endian)
 *  - bits 48..51: version 0b0111 (7)
 *  - bits 52..63: 12-bit monotonic sequence counter within the same millisecond
 *  - bits 64..65: RFC 9562 variant 0b10
 *  - bits 66..127: 62 bits of CSPRNG randomness
 */
export function generateUuidV7(nowMs: number = Date.now()): string {
  let ts = Math.trunc(nowMs);
  if (ts < 0) {
    throw new RangeError('UUIDv7 timestamp must be non-negative');
  }

  if (ts > lastTimestampMs) {
    lastTimestampMs = ts;
    // Seed 12-bit sequence with random low 10 bits so it rarely overflows within 1ms
    const seed = randomBytes(2);
    subMsSeq = ((seed[0]! << 8) | seed[1]!) & 0x03ff;
  } else {
    ts = lastTimestampMs;
    subMsSeq += 1;
    if (subMsSeq > 0x0fff) {
      ts += 1;
      lastTimestampMs = ts;
      subMsSeq = 0;
    }
  }

  const bytes = randomBytes(16);

  // 48-bit timestamp big-endian
  bytes[0] = Math.floor(ts / 0x10000000000) & 0xff;
  bytes[1] = Math.floor(ts / 0x100000000) & 0xff;
  bytes[2] = (ts >>> 24) & 0xff;
  bytes[3] = (ts >>> 16) & 0xff;
  bytes[4] = (ts >>> 8) & 0xff;
  bytes[5] = ts & 0xff;

  // Version 7 (high nibble) + top 4 bits of 12-bit monotonic sequence
  bytes[6] = 0x70 | ((subMsSeq >>> 8) & 0x0f);
  bytes[7] = subMsSeq & 0xff;

  // RFC 9562 variant 10xxxxxx
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function isValidUuidV7(value: string): boolean {
  return UUID_V7_REGEX.test(value);
}

export function extractUuidV7TimestampMs(uuid: string): number {
  if (!isValidUuidV7(uuid)) {
    throw new Error(`Invalid UUIDv7: "${uuid}"`);
  }
  const hex = uuid.replace(/-/g, '').slice(0, 12);
  return Number.parseInt(hex, 16);
}
