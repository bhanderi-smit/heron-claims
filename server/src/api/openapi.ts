import { OpenApiGeneratorV31, OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';
import {
  claimPrioritySchema,
  claimStatusSchema,
  coverTypeSchema,
  extractionStatusSchema,
  publicRecordPaymentSchema,
  typeOfLossSchema,
} from '../domain/schemas.js';

function buildOpenApiDocument(): Record<string, unknown> {
  const registry = new OpenAPIRegistry();

  registry.registerComponent('securitySchemes', 'ApiKeyBearerAuth', {
    type: 'http',
    scheme: 'bearer',
    bearerFormat: 'API Key (hc_live_*)',
    description:
      'Partner API key created by an organisation Admin (`Authorization: Bearer hc_live_<32hex>`).',
  });

  const ErrorDetailSchema = registry.register(
    'ErrorResponse',
    z
      .object({
        error: z.object({
          code: z.string().openapi({ example: 'VALIDATION_ERROR' }),
          message: z.string().openapi({ example: 'Request validation failed' }),
          details: z.unknown().optional(),
        }),
      })
      .openapi('ErrorResponse'),
  );

  const PublicPolicySchema = registry.register(
    'PublicPolicy',
    z
      .object({
        id: z.string().uuid().openapi({ example: '0195a0a0-0000-7000-8000-000000000001' }),
        policyNumber: z.string().openapi({ example: 'HH-3318402' }),
        policyholderName: z.string().openapi({ example: 'Helen Marsh' }),
        coverType: coverTypeSchema.openapi({ example: 'HOME' }),
        excessAmount: z.string().openapi({ example: '250.00' }),
      })
      .openapi('PublicPolicy'),
  );

  const ClaimPublicSchema = registry.register(
    'ClaimPublicDTO',
    z
      .object({
        id: z.string().uuid().openapi({ example: '0195a0a0-0000-7000-8000-000000000010' }),
        claimReference: z.string().openapi({ example: 'CLM-20261216-A1B2C3' }),
        externalReference: z.string().nullable().openapi({ example: 'PARTNER-REF-1001' }),
        status: claimStatusSchema.openapi({ example: 'REPORTED' }),
        priority: claimPrioritySchema.nullable().openapi({ example: 'NORMAL' }),
        receivedAt: z.string().datetime().openapi({ example: '2026-12-16T10:15:00.000Z' }),
        acknowledgementDeadlineAt: z
          .string()
          .datetime()
          .openapi({ example: '2026-12-23T23:59:59.999Z' }),
        isOverdue: z.boolean().openapi({ example: false }),
        acknowledgedAt: z.string().datetime().nullable().openapi({ example: null }),
        extractionStatus: extractionStatusSchema.openapi({ example: 'COMPLETED' }),
        policyId: z.string().uuid().nullable().openapi({ example: null }),
        policy: PublicPolicySchema.nullable(),
        policyNumberValue: z.string().nullable().openapi({ example: 'HH-3318402' }),
        policyholderNameValue: z.string().nullable().openapi({ example: 'Helen Marsh' }),
        incidentDate: z.string().nullable().openapi({ example: '2026-11-22' }),
        typeOfLoss: typeOfLossSchema.nullable().openapi({ example: 'WATER_DAMAGE' }),
        amountClaimed: z.string().nullable().openapi({ example: '2145.00' }),
        description: z
          .string()
          .nullable()
          .openapi({ example: 'Pipe under the bathroom sink cracked causing water damage.' }),
        settlementAmount: z.string().nullable().openapi({ example: null }),
        excessSnapshot: z.string().nullable().openapi({ example: null }),
        amountPayable: z.string().nullable().openapi({ example: null }),
        totalPaid: z.string().openapi({ example: '0.00' }),
        approvedAt: z.string().datetime().nullable().openapi({ example: null }),
        deniedReason: z.string().nullable().openapi({ example: null }),
        settledAt: z.string().datetime().nullable().openapi({ example: null }),
        version: z.number().int().min(1).openapi({ example: 1 }),
        createdAt: z.string().datetime().openapi({ example: '2026-12-16T10:15:00.000Z' }),
        updatedAt: z.string().datetime().openapi({ example: '2026-12-16T10:15:00.000Z' }),
      })
      .openapi('ClaimPublicDTO'),
  );

  const PublicPaymentSchema = registry.register(
    'PublicPaymentDTO',
    z
      .object({
        id: z.string().uuid(),
        claimId: z.string().uuid(),
        amount: z.string().openapi({ example: '250.00' }),
        paymentDate: z.string().openapi({ example: '2026-12-16' }),
        paymentReference: z.string().openapi({ example: 'BACS-2026-99104' }),
        recordedByType: z.enum(['USER', 'API_KEY']).openapi({ example: 'API_KEY' }),
        recordedByApiKeyId: z.string().uuid().nullable(),
        createdAt: z.string().datetime(),
      })
      .openapi('PublicPaymentDTO'),
  );

  const PublicClaimsListResponseSchema = registry.register(
    'PublicClaimsListResponse',
    z
      .object({
        data: z.array(ClaimPublicSchema),
        nextCursor: z.string().nullable().openapi({ example: null }),
        hasMore: z.boolean().openapi({ example: false }),
      })
      .openapi('PublicClaimsListResponse'),
  );

  const PublicClaimSingleResponseSchema = registry.register(
    'PublicClaimResponse',
    z
      .object({
        data: ClaimPublicSchema,
      })
      .openapi('PublicClaimResponse'),
  );

  const PublicRecordPaymentResponseSchema = registry.register(
    'PublicRecordPaymentResponse',
    z
      .object({
        data: z.object({
          payment: PublicPaymentSchema,
          claimStatus: claimStatusSchema.openapi({ example: 'PARTLY_PAID' }),
          totalPaid: z.string().openapi({ example: '250.00' }),
          amountPayable: z.string().openapi({ example: '1895.00' }),
        }),
      })
      .openapi('PublicRecordPaymentResponse'),
  );

  registry.register('PublicRecordPaymentRequest', publicRecordPaymentSchema);

  const rateLimitHeaders = {
    'X-RateLimit-Limit': {
      description: 'Maximum requests allowed per 60-second sliding window for this API key',
      schema: { type: 'integer' as const, example: 120 },
    },
    'X-RateLimit-Remaining': {
      description: 'Remaining requests in the current 60-second sliding window',
      schema: { type: 'integer' as const, example: 119 },
    },
    'X-RateLimit-Reset': {
      description: 'Unix epoch timestamp (seconds) when capacity frees up',
      schema: { type: 'integer' as const, example: 1797450060 },
    },
  };

  const commonSecurity = [{ ApiKeyBearerAuth: [] }];

  registry.registerPath({
    method: 'get',
    path: '/public/v1/claims',
    tags: ['Public Partner API — Claims'],
    summary: 'List organisation claims with keyset cursor pagination',
    description:
      'Returns claims belonging strictly to the API key organisation, ordered ascending by `(updatedAt, id)`. Policyholder date of birth is omitted.',
    security: commonSecurity,
    request: {
      query: z.object({
        status: claimStatusSchema.optional().openapi({
          description: 'Filter claims by current workflow status',
        }),
        changedSince: z.string().datetime().optional().openapi({
          description:
            'ISO-8601 UTC/offset timestamp; returns claims with `updatedAt >= changedSince`',
          example: '2026-12-16T00:00:00.000Z',
        }),
        cursor: z.string().optional().openapi({
          description: 'Opaque base64url `(updatedAt, id)` keyset pagination cursor',
        }),
        limit: z.coerce.number().int().min(1).max(100).default(25).openapi({
          description: 'Page size between 1 and 100 (default 25)',
          example: 25,
        }),
      }),
    },
    responses: {
      200: {
        description: 'Paginated list of claims',
        headers: rateLimitHeaders,
        content: {
          'application/json': { schema: PublicClaimsListResponseSchema },
        },
      },
      400: {
        description: 'Invalid query parameters or pagination cursor',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      401: {
        description: 'Missing, invalid, or revoked API key',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      429: {
        description: 'Per-key sliding-window rate limit exceeded',
        headers: {
          ...rateLimitHeaders,
          'Retry-After': {
            description: 'Seconds to wait before retrying',
            schema: { type: 'integer', example: 15 },
          },
        },
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
    },
  });

  registry.registerPath({
    method: 'get',
    path: '/public/v1/claims/{id}',
    tags: ['Public Partner API — Claims'],
    summary: 'Fetch a single claim by ID',
    description:
      'Returns the partner-facing claim representation (without policyholder DOB). Cross-organisation IDs return `404`.',
    security: commonSecurity,
    request: {
      params: z.object({
        id: z.string().uuid().openapi({
          param: { name: 'id', in: 'path' },
          example: '0195a0a0-0000-7000-8000-000000000010',
        }),
      }),
    },
    responses: {
      200: {
        description: 'Claim detail',
        headers: rateLimitHeaders,
        content: {
          'application/json': { schema: PublicClaimSingleResponseSchema },
        },
      },
      401: {
        description: 'Missing, invalid, or revoked API key',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      404: {
        description: 'Claim not found in this organisation',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      429: {
        description: 'Rate limit exceeded',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/public/v1/claims',
    tags: ['Public Partner API — Claims'],
    summary: 'Submit a new claim PDF (READ_WRITE scope)',
    description:
      'Uploads a PDF (`<= 10 MB`, verified `%PDF-` header), creates a claim in `REPORTED` state, and queues local PDF extraction. Supply optional `externalReference` for idempotency (`409` on duplicate within organisation).',
    security: commonSecurity,
    request: {
      body: {
        required: true,
        content: {
          'multipart/form-data': {
            schema: z.object({
              file: z.string().openapi({
                format: 'binary',
                description: 'Claim document PDF file (max 10 MB, application/pdf)',
              }),
              externalReference: z.string().max(128).optional().openapi({
                description:
                  'Optional partner idempotency reference (empty string normalized to null)',
                example: 'PARTNER-REF-1001',
              }),
            }),
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Claim created and queued for PDF extraction',
        headers: rateLimitHeaders,
        content: {
          'application/json': { schema: PublicClaimSingleResponseSchema },
        },
      },
      400: {
        description: 'Missing/invalid PDF or validation error',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      401: {
        description: 'Missing, invalid, or revoked API key',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      403: {
        description: 'API key lacks READ_WRITE scope',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      409: {
        description: 'Duplicate externalReference within organisation',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      413: {
        description: 'PDF file exceeds 10 MB limit',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      429: {
        description: 'Rate limit exceeded',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
    },
  });

  registry.registerPath({
    method: 'post',
    path: '/public/v1/claims/{id}/payments',
    tags: ['Public Partner API — Payments'],
    summary: 'Record a payment against an approved claim (READ_WRITE scope)',
    description:
      'Records a positive payment inside a `SELECT ... FOR UPDATE` MySQL transaction without requiring `expectedVersion` (while incrementing `claims.version`). Defaults omitted `paymentDate` to today in the organisation timezone and rejects future dates or overpayments (`422`).',
    security: commonSecurity,
    request: {
      params: z.object({
        id: z.string().uuid().openapi({
          param: { name: 'id', in: 'path' },
          example: '0195a0a0-0000-7000-8000-000000000010',
        }),
      }),
      body: {
        required: true,
        content: {
          'application/json': {
            schema: publicRecordPaymentSchema,
          },
        },
      },
    },
    responses: {
      201: {
        description: 'Payment recorded and claim status/totals updated',
        headers: rateLimitHeaders,
        content: {
          'application/json': { schema: PublicRecordPaymentResponseSchema },
        },
      },
      400: {
        description: 'Malformed request body',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      401: {
        description: 'Missing, invalid, or revoked API key',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      403: {
        description: 'API key lacks READ_WRITE scope',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      404: {
        description: 'Claim not found in this organisation',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      422: {
        description:
          'Domain rule violation (INVALID_PAYMENT_AMOUNT, INVALID_PAYMENT_DATE, PAYMENT_EXCEEDS_PAYABLE, or INVALID_STATUS_TRANSITION)',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
      429: {
        description: 'Rate limit exceeded',
        content: { 'application/json': { schema: ErrorDetailSchema } },
      },
    },
  });

  const generator = new OpenApiGeneratorV31(registry.definitions);
  return generator.generateDocument({
    openapi: '3.1.0',
    info: {
      title: 'Heron Claims — Public Partner API',
      version: '1.0.0',
      description:
        'Multi-tenant property insurance claims partner API. Authenticate using an organisation-scoped Bearer API key (`hc_live_*`). Rate-limited per key using a 60-second sliding window.',
    },
    servers: [{ url: '/', description: 'Current host (Nginx gateway)' }],
  }) as unknown as Record<string, unknown>;
}

let cachedDocument: Record<string, unknown> | null = null;

export function getOpenApiDocument(): Record<string, unknown> {
  if (!cachedDocument) {
    cachedDocument = buildOpenApiDocument();
  }
  return cachedDocument;
}
