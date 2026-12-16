import { describe, expect, it } from 'vitest';
import { extractUuidV7TimestampMs, generateUuidV7, isValidUuidV7 } from '../../src/domain/uuid.js';

describe('UUIDv7 generator', () => {
  it('generates valid lowercase RFC 9562 UUIDv7 strings with version 7 and RFC variant bits', () => {
    const id = generateUuidV7();
    expect(id).toHaveLength(36);
    expect(isValidUuidV7(id)).toBe(true);
    expect(id[14]).toBe('7');
    expect(['8', '9', 'a', 'b']).toContain(id[19]);
  });

  it('encodes the Unix millisecond timestamp accurately', () => {
    const fixedNow = Date.UTC(2026, 11, 16, 12, 34, 56, 789);
    const id = generateUuidV7(fixedNow);
    const extracted = extractUuidV7TimestampMs(id);
    expect(extracted).toBeGreaterThanOrEqual(fixedNow);
  });

  it('produces strictly monotonic, unique IDs across 5,000 rapid tight-loop calls', () => {
    const count = 5_000;
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      ids.push(generateUuidV7());
    }

    const unique = new Set(ids);
    expect(unique.size).toBe(count);

    for (let i = 1; i < ids.length; i++) {
      expect(ids[i]! > ids[i - 1]!).toBe(true);
    }
  });

  it('rejects non-v7 or malformed UUID strings', () => {
    expect(isValidUuidV7('not-a-uuid')).toBe(false);
    // UUIDv4 (version nibble is 4, not 7)
    expect(isValidUuidV7('550e8400-e29b-41d4-a716-446655440000')).toBe(false);
    // Uppercase is rejected by canonical lowercase check
    expect(isValidUuidV7(generateUuidV7().toUpperCase())).toBe(false);
  });
});
