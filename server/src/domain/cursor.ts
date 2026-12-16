const UUID_LIKE_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface TimestampIdCursor {
  timestamp: Date;
  id: string;
}

export function encodeTimestampIdCursor(timestamp: Date | string, id: string): string {
  const iso = timestamp instanceof Date ? timestamp.toISOString() : new Date(timestamp).toISOString();
  const payload = JSON.stringify({ t: iso, id });
  return Buffer.from(payload, 'utf8').toString('base64url');
}

export function decodeTimestampIdCursor(cursor: string): TimestampIdCursor | null {
  try {
    const raw = Buffer.from(cursor, 'base64url').toString('utf8');
    const parsed = JSON.parse(raw) as { t?: unknown; id?: unknown };
    if (typeof parsed.t !== 'string' || typeof parsed.id !== 'string') {
      return null;
    }
    if (!UUID_LIKE_REGEX.test(parsed.id)) {
      return null;
    }
    const timestamp = new Date(parsed.t);
    if (Number.isNaN(timestamp.getTime())) {
      return null;
    }
    return { timestamp, id: parsed.id };
  } catch {
    return null;
  }
}
