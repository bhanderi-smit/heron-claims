import { describe, expect, it } from 'vitest';
import { sanitizeWebhookPayload } from '../../src/api/routes/webhooks.js';
import {
  listExtractionFailuresQuerySchema,
  listWebhookDeliveriesQuerySchema,
  retryExtractionSchema,
} from '../../src/domain/schemas.js';
import {
  isMetricsRequestAuthorized,
  normalizeHttpRoute,
} from '../../src/infra/metrics.js';

describe('DEF Batch 1 Unit — Prometheus Route Normalization, Metrics Auth, DOB Sanitizer & Schemas', () => {
  it('normalizes Express routes to low-cardinality templates and collapses 404/docs paths', () => {
    expect(
      normalizeHttpRoute({
        baseUrl: '/api/v1/claims',
        path: '/01950000-0000-7000-8000-000000000001/retry-extraction',
        route: { path: '/:id/retry-extraction' },
      }),
    ).toBe('/api/v1/claims/:id/retry-extraction');

    expect(
      normalizeHttpRoute({
        baseUrl: '/api/v1/webhooks',
        path: '/01950000-0000-7000-8000-000000000001/deliveries',
        route: { path: '/:id/deliveries' },
      }),
    ).toBe('/api/v1/webhooks/:id/deliveries');

    expect(
      normalizeHttpRoute({
        baseUrl: '/api/v1/claims',
        path: '/',
        route: { path: '/' },
      }),
    ).toBe('/api/v1/claims');

    expect(
      normalizeHttpRoute({
        baseUrl: '',
        path: '/metrics',
        route: { path: '/metrics' },
      }),
    ).toBe('/metrics');

    expect(
      normalizeHttpRoute({
        baseUrl: '/docs',
        path: '/swagger-ui-init.js',
        route: undefined,
      }),
    ).toBe('/docs');

    // Express 5 error-unwound req.baseUrl === '' falls back cleanly to res.locals.metricsBaseUrl
    expect(
      normalizeHttpRoute(
        {
          baseUrl: '',
          path: '/01950000-0000-7000-8000-000000000001',
          route: { path: '/:id' },
        },
        '/api/v1/webhooks',
      ),
    ).toBe('/api/v1/webhooks/:id');

    // Router-level auth/RBAC rejection (403) before matching sub-route collapses to bounded mount prefix
    expect(
      normalizeHttpRoute(
        {
          baseUrl: '',
          path: '/01950000-0000-7000-8000-000000000001/deliveries',
          route: undefined,
        },
        '/api/v1/webhooks',
      ),
    ).toBe('/api/v1/webhooks');

    // Unmatched arbitrary scanner/UUID paths MUST collapse to constant '__unmatched__'
    expect(
      normalizeHttpRoute({
        baseUrl: '',
        path: '/wp-admin/random-uuid-1234',
        route: undefined,
      }),
    ).toBe('__unmatched__');
  });

  it('enforces optional METRICS_AUTH_TOKEN with constant-time Bearer validation', () => {
    expect(isMetricsRequestAuthorized(undefined, '')).toBe(true);
    expect(isMetricsRequestAuthorized(undefined, '   ')).toBe(true);

    expect(isMetricsRequestAuthorized(undefined, 'secret-scrape-token')).toBe(false);
    expect(isMetricsRequestAuthorized('Basic abc', 'secret-scrape-token')).toBe(false);
    expect(isMetricsRequestAuthorized('Bearer wrong-token', 'secret-scrape-token')).toBe(false);
    expect(isMetricsRequestAuthorized('Bearer secret-scrape-token', 'secret-scrape-token')).toBe(
      true,
    );
  });

  it('recursively strips policyholderDob and policyholder_dob keys from webhook payloads', () => {
    const dirty = {
      id: 'del-1',
      event: 'claim.status_changed',
      data: {
        claimId: 'claim-1',
        policyholderDob: '1985-04-12',
        nested: {
          policyholder_dob: '1985-04-12',
          status: 'APPROVED',
        },
        items: [{ amount: '100.00', policyholderDob: '1990-01-01' }],
      },
    };

    const clean = sanitizeWebhookPayload(dirty) as Record<string, unknown>;
    expect(JSON.stringify(clean)).not.toContain('1985-04-12');
    expect(JSON.stringify(clean)).not.toContain('1990-01-01');
    expect(JSON.stringify(clean)).not.toContain('policyholderDob');
    expect(JSON.stringify(clean)).not.toContain('policyholder_dob');
    expect((clean.data as Record<string, unknown>).claimId).toBe('claim-1');
  });

  it('validates DEF-2 and DEF-3 query and body Zod schemas', () => {
    expect(listWebhookDeliveriesQuerySchema.parse({})).toEqual({
      status: undefined,
      eventType: undefined,
      cursor: undefined,
      limit: 25,
    });
    expect(
      listWebhookDeliveriesQuerySchema.parse({
        status: 'FAILED',
        eventType: 'claim.approved',
        limit: '10',
      }),
    ).toMatchObject({ status: 'FAILED', eventType: 'claim.approved', limit: 10 });
    expect(() => listWebhookDeliveriesQuerySchema.parse({ status: 'INVALID' })).toThrow();

    expect(listExtractionFailuresQuerySchema.parse({ limit: '50' })).toMatchObject({ limit: 50 });
    expect(() => listExtractionFailuresQuerySchema.parse({ limit: '500' })).toThrow();

    expect(retryExtractionSchema.parse({})).toEqual({ expectedVersion: undefined });
    expect(retryExtractionSchema.parse({ expectedVersion: 3 })).toEqual({ expectedVersion: 3 });
    expect(() => retryExtractionSchema.parse({ expectedVersion: 0 })).toThrow();
  });
});
