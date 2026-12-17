import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  chooseHttpLogLevel,
  resolveRequestId,
} from '../../src/api/middleware/requestLogger.js';
import {
  createLogger,
  getActiveRequestId,
  resolveLogLevel,
  runWithRequestContext,
} from '../../src/infra/logger.js';

function createMemoryLogStream(): { stream: Writable; entries: Array<Record<string, unknown>> } {
  const entries: Array<Record<string, unknown>> = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      const text = chunk.toString('utf8').trim();
      for (const line of text.split('\n')) {
        if (line.trim().length > 0) {
          entries.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
      callback();
    },
  });
  return { stream, entries };
}

describe('Structured Logging (Pino) Unit Tests', () => {
  it('emits valid NDJSON with string level, ISO timestamp, service, instanceId, and serialized errors', () => {
    const { stream, entries } = createMemoryLogStream();
    const logger = createLogger({ service: 'api', level: 'info', destination: stream });

    logger.info({ event: 'server.listening', port: 3000 }, 'API server listening');
    logger.error({ err: new Error('Simulated DB timeout'), event: 'db.error' }, 'Database failure');

    expect(entries).toHaveLength(2);
    expect(entries[0]!.level).toBe('info');
    expect(entries[0]!.service).toBe('api');
    expect(typeof entries[0]!.time).toBe('string');
    expect(Number.isNaN(Date.parse(String(entries[0]!.time)))).toBe(false);
    expect(entries[0]!.event).toBe('server.listening');
    expect(entries[0]!.msg).toBe('API server listening');

    expect(entries[1]!.level).toBe('error');
    const errObj = entries[1]!.err as Record<string, unknown>;
    expect(errObj.type).toBe('Error');
    expect(errObj.message).toBe('Simulated DB timeout');
    expect(typeof errObj.stack).toBe('string');
  });

  it('redacts passwords, tokens, API keys, webhook secrets, and policyholderDob at top and nested levels', () => {
    const { stream, entries } = createMemoryLogStream();
    const logger = createLogger({ service: 'api', level: 'info', destination: stream });

    logger.info(
      {
        claimId: 'claim-123',
        password: 'SuperSecretPassword!',
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret',
        policyholderDob: '1988-05-14',
        rawKey: 'hc_live_0123456789abcdef0123456789abcdef',
        signingSecret: 'whsec_super_secret',
        nested: {
          passwordHash: '$2a$10$hash',
          policyholder_dob: '1991-09-20',
          token: 'jwt-token-value',
          safeField: 'keep-me',
        },
      },
      'Redaction test',
    );

    expect(entries).toHaveLength(1);
    const rawJson = JSON.stringify(entries[0]);
    expect(rawJson).not.toContain('SuperSecretPassword!');
    expect(rawJson).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(rawJson).not.toContain('1988-05-14');
    expect(rawJson).not.toContain('1991-09-20');
    expect(rawJson).not.toContain('hc_live_0123456789abcdef');
    expect(rawJson).not.toContain('whsec_super_secret');
    expect(rawJson).not.toContain('$2a$10$hash');
    expect(rawJson).not.toContain('jwt-token-value');

    expect(entries[0]!.claimId).toBe('claim-123');
    expect(entries[0]!.password).toBe('[REDACTED]');
    expect(entries[0]!.policyholderDob).toBe('[REDACTED]');
    expect((entries[0]!.nested as Record<string, unknown>).safeField).toBe('keep-me');
    expect((entries[0]!.nested as Record<string, unknown>).policyholder_dob).toBe('[REDACTED]');
  });

  it('automatically injects requestId via AsyncLocalStorage into root and child logs', () => {
    const { stream, entries } = createMemoryLogStream();
    const logger = createLogger({ service: 'api', level: 'info', destination: stream });
    const child = logger.child({ module: 'claims' });

    expect(getActiveRequestId()).toBeUndefined();

    runWithRequestContext('req-trace-abc12345', () => {
      expect(getActiveRequestId()).toBe('req-trace-abc12345');
      logger.info({ event: 'outer' }, 'Outer log');
      child.warn({ event: 'inner' }, 'Inner child log');
    });

    expect(getActiveRequestId()).toBeUndefined();
    logger.info({ event: 'outside' }, 'Outside request context');

    expect(entries).toHaveLength(3);
    expect(entries[0]!.requestId).toBe('req-trace-abc12345');
    expect(entries[1]!.requestId).toBe('req-trace-abc12345');
    expect(entries[1]!.module).toBe('claims');
    expect(entries[2]!.requestId).toBeUndefined();
  });

  it('validates inbound X-Request-Id and generates UUIDv7 fallback for missing or unsafe values', () => {
    expect(resolveRequestId('req_2026-12-17.abc123')).toBe('req_2026-12-17.abc123');
    expect(resolveRequestId(['valid-id-12345678', 'ignored-second'])).toBe('valid-id-12345678');

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    expect(resolveRequestId(undefined)).toMatch(uuidRegex);
    expect(resolveRequestId('short')).toMatch(uuidRegex);
    expect(resolveRequestId('bad id with spaces')).toMatch(uuidRegex);
    expect(resolveRequestId('evil\r\nheader-inject')).toMatch(uuidRegex);
    expect(resolveRequestId('<script>alert(1)</script>')).toMatch(uuidRegex);
  });

  it('downgrades successful health/metrics probes to debug and elevates 4xx/5xx appropriately', () => {
    expect(chooseHttpLogLevel(200, '/health/live')).toBe('debug');
    expect(chooseHttpLogLevel(200, '/health/ready')).toBe('debug');
    expect(chooseHttpLogLevel(200, '/metrics')).toBe('debug');
    expect(chooseHttpLogLevel(503, '/health/ready')).toBe('error');
    expect(chooseHttpLogLevel(401, '/metrics')).toBe('warn');

    expect(chooseHttpLogLevel(200, '/api/v1/claims')).toBe('info');
    expect(chooseHttpLogLevel(201, '/api/v1/claims')).toBe('info');
    expect(chooseHttpLogLevel(404, '/api/v1/claims/123')).toBe('warn');
    expect(chooseHttpLogLevel(429, '/api/v1/auth/login')).toBe('warn');
    expect(chooseHttpLogLevel(500, '/api/v1/claims')).toBe('error');
  });

  it('resolves LOG_LEVEL defaults cleanly per NODE_ENV', () => {
    expect(resolveLogLevel('', 'production')).toBe('info');
    expect(resolveLogLevel('', 'development')).toBe('info');
    expect(resolveLogLevel('', 'test')).toBe('silent');
    expect(resolveLogLevel('debug', 'test')).toBe('debug');
    expect(resolveLogLevel('warn', 'production')).toBe('warn');
  });
});
