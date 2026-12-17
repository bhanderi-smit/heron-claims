import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/api/app.js';
import { resetEnvCache } from '../../src/config/env.js';
import { closeDbPool } from '../../src/infra/db.js';
import { closeRedisClient } from '../../src/infra/redis.js';
import { closeS3Client } from '../../src/infra/s3.js';

const NGINX_BASE_URL = process.env.NGINX_BASE_URL ?? 'http://nginx';

describe('Structured Logging & X-Request-Id Propagation Integration (Nginx + Multi-API)', () => {
  afterAll(async () => {
    await closeS3Client();
    await closeRedisClient();
    await closeDbPool();
  });

  it('generates X-Request-Id automatically through Nginx when omitted and echoes valid inbound X-Request-Id across api-1 & api-2', async () => {
    // 1. Omitted header -> Nginx generates $request_id and API echoes it back
    const autoRes = await fetch(`${NGINX_BASE_URL}/health/live`);
    expect(autoRes.status).toBe(200);
    const autoId = autoRes.headers.get('x-request-id');
    expect(autoId).toBeTruthy();
    expect(autoId!).toMatch(/^[A-Za-z0-9._-]{8,128}$/);

    // 2. Explicit valid X-Request-Id -> preserved identically across both api-1 and api-2
    const seenInstances = new Set<string>();
    for (let i = 0; i < 10; i += 1) {
      const traceId = `heron-trace-req-${i}-abcdef01`;
      const res = await fetch(`${NGINX_BASE_URL}/health/live`, {
        headers: { 'X-Request-Id': traceId },
      });
      expect(res.status).toBe(200);
      expect(res.headers.get('x-request-id')).toBe(traceId);
      const instanceId = res.headers.get('x-instance-id');
      if (instanceId) {
        seenInstances.add(instanceId);
      }
    }
    expect(seenInstances.has('api-1')).toBe(true);
    expect(seenInstances.has('api-2')).toBe(true);
  });

  it('replaces malformed inbound X-Request-Id with a clean UUIDv7 and exposes X-Request-Id in CORS headers', async () => {
    const prevCors = process.env.CORS_ALLOWED_ORIGINS;
    try {
      process.env.CORS_ALLOWED_ORIGINS = 'https://app.heron-claims.test';
      resetEnvCache();
      const app = createApp();

      const res = await request(app)
        .get('/health/live')
        .set('Origin', 'https://app.heron-claims.test')
        .set('X-Request-Id', 'bad id <script>!');

      expect(res.status).toBe(200);
      expect(res.headers['x-request-id']).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      );
      const exposed = String(res.headers['access-control-expose-headers'] ?? '');
      expect(exposed.toLowerCase()).toContain('x-request-id');
    } finally {
      if (prevCors === undefined) {
        delete process.env.CORS_ALLOWED_ORIGINS;
      } else {
        process.env.CORS_ALLOWED_ORIGINS = prevCors;
      }
      resetEnvCache();
    }
  });
});
