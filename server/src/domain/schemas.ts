import { z } from 'zod';
import {
  API_KEY_ACCESS_LEVELS,
  APPROVER_GROUP_TYPES,
  AUDIT_ENTITY_TYPES,
  CLAIM_PRIORITIES,
  CLAIM_STATUSES,
  COMMENT_TYPES,
  COVER_TYPES,
  DECISION_TYPES,
  EXPORT_JOB_STATUSES,
  EXTRACTION_STATUSES,
  RULE_COMBINATORS,
  RULE_FIELDS,
  RULE_OPERATORS,
  RULE_OUTCOME_TYPES,
  TYPES_OF_LOSS,
  USER_ROLES,
  WEBHOOK_DELIVERY_STATUSES,
  WEBHOOK_EVENTS,
} from './enums.js';
import { fromMinorUnits, toMinorUnits } from './money.js';
import { DOB_MASKED_PLACEHOLDER } from './policyDto.js';
import { isValidUuidV7 } from './uuid.js';

export function isValidIanaTimezone(tz: string): boolean {
  if (!tz || tz.length > 64) {
    return false;
  }
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function isValidCalendarDate(dateStr: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    return false;
  }
  const [yStr, mStr, dStr] = dateStr.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const day = Number(dStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

export const uuidV7Schema = z.string().refine(isValidUuidV7, {
  message: 'Must be a valid UUIDv7 string',
});

export const ianaTimezoneSchema = z
  .string()
  .trim()
  .min(1, 'Timezone is required')
  .max(64, 'Timezone must be at most 64 characters')
  .refine(isValidIanaTimezone, {
    message: 'Must be a valid IANA timezone (e.g. Europe/London)',
  });

export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be an ISO date in YYYY-MM-DD format')
  .refine(isValidCalendarDate, {
    message: 'Must be a valid calendar date in YYYY-MM-DD format',
  });

export const dobDateSchema = isoDateSchema
  .refine((val) => val >= '1900-01-01', {
    message: 'Date of birth must be on or after 1900-01-01',
  })
  .refine((val) => val <= new Date().toISOString().slice(0, 10), {
    message: 'Date of birth cannot be in the future',
  });

export const currencyCodeSchema = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/, 'Must be a 3-letter ISO currency code');

/**
 * Accepts string ("18450.00") or finite number (18450) with <= 2 decimals
 * and normalizes to a canonical DECIMAL(12,2) string.
 */
export const nonNegativeMoneySchema = z
  .union([z.string(), z.number()])
  .transform((val, ctx): string => {
    try {
      const minor = toMinorUnits(val);
      if (minor < 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Amount must be non-negative',
        });
        return z.NEVER;
      }
      return fromMinorUnits(minor);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : 'Invalid money amount',
      });
      return z.NEVER;
    }
  });

export const positiveMoneySchema = z
  .union([z.string(), z.number()])
  .transform((val, ctx): string => {
    try {
      const minor = toMinorUnits(val);
      if (minor <= 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Amount must be greater than zero',
        });
        return z.NEVER;
      }
      return fromMinorUnits(minor);
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : 'Invalid money amount',
      });
      return z.NEVER;
    }
  });

export const userRoleSchema = z.enum(USER_ROLES);
export const coverTypeSchema = z.enum(COVER_TYPES);
export const claimStatusSchema = z.enum(CLAIM_STATUSES);
export const claimPrioritySchema = z.enum(CLAIM_PRIORITIES);
export const extractionStatusSchema = z.enum(EXTRACTION_STATUSES);
export const typeOfLossSchema = z.enum(TYPES_OF_LOSS);
export const approverGroupTypeSchema = z.enum(APPROVER_GROUP_TYPES);
export const ruleCombinatorSchema = z.enum(RULE_COMBINATORS);
export const ruleOutcomeTypeSchema = z.enum(RULE_OUTCOME_TYPES);
export const ruleOperatorSchema = z.enum(RULE_OPERATORS);
export const ruleFieldSchema = z.enum(RULE_FIELDS);
export const decisionTypeSchema = z.enum(DECISION_TYPES);
export const commentTypeSchema = z.enum(COMMENT_TYPES);
export const auditEntityTypeSchema = z.enum(AUDIT_ENTITY_TYPES);
export const apiKeyAccessLevelSchema = z.enum(API_KEY_ACCESS_LEVELS);
export const webhookEventSchema = z.enum(WEBHOOK_EVENTS);
export const webhookDeliveryStatusSchema = z.enum(WEBHOOK_DELIVERY_STATUSES);
export const exportJobStatusSchema = z.enum(EXPORT_JOB_STATUSES);

// -----------------------------------------------------------------------------
// M2 Request Schemas (Auth, Organisation Settings, Users, Policies)
// -----------------------------------------------------------------------------

export const emailSchema = z
  .string()
  .trim()
  .email('Must be a valid email address')
  .max(255, 'Email must be at most 255 characters')
  .transform((val) => val.toLowerCase());

export const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required').max(128),
});

export const updateOrganisationSchema = z
  .object({
    name: z.string().trim().min(1, 'Organisation name is required').max(150).optional(),
    timezone: ianaTimezoneSchema.optional(),
    currency: currencyCodeSchema.optional(),
    acknowledgementBusinessDays: z
      .number()
      .int('Must be a whole number')
      .min(1, 'Acknowledgement business days must be between 1 and 60')
      .max(60, 'Acknowledgement business days must be between 1 and 60')
      .optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.timezone !== undefined ||
      data.currency !== undefined ||
      data.acknowledgementBusinessDays !== undefined,
    { message: 'At least one field must be provided to update organisation settings' },
  );

export const createUserSchema = z.object({
  email: emailSchema,
  password: z
    .string()
    .min(8, 'Password must be at least 8 characters')
    .max(128, 'Password must be at most 128 characters'),
  fullName: z.string().trim().min(1, 'Full name is required').max(150),
  role: userRoleSchema,
  timezone: ianaTimezoneSchema.optional(),
  isActive: z.boolean().optional().default(true),
});

export const updateUserSchema = z
  .object({
    fullName: z.string().trim().min(1, 'Full name is required').max(150).optional(),
    role: userRoleSchema.optional(),
    timezone: ianaTimezoneSchema.optional(),
    isActive: z.boolean().optional(),
    password: z
      .string()
      .min(8, 'Password must be at least 8 characters')
      .max(128, 'Password must be at most 128 characters')
      .optional(),
  })
  .refine(
    (data) =>
      data.fullName !== undefined ||
      data.role !== undefined ||
      data.timezone !== undefined ||
      data.isActive !== undefined ||
      data.password !== undefined,
    { message: 'At least one field must be provided to update the user' },
  );

export const listUsersQuerySchema = z.object({
  role: userRoleSchema.optional(),
  isActive: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  q: z
    .string()
    .trim()
    .max(150)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});

export const createPolicySchema = z.object({
  policyNumber: z.string().trim().min(1, 'Policy number is required').max(64),
  policyholderName: z.string().trim().min(1, 'Policyholder name is required').max(200),
  policyholderDob: dobDateSchema,
  coverType: coverTypeSchema,
  excessAmount: nonNegativeMoneySchema,
});

/**
 * Partial PATCH schema for policies (E1):
 * - Omitting policyholderDob, sending null, "", or the masked placeholder ("••••-••-••")
 *   normalizes to `undefined` so the existing DB DOB is preserved untouched.
 * - Sending a valid YYYY-MM-DD updates DOB and logs POLICY_DOB_UPDATED.
 */
const optionalPatchDobSchema = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((val, ctx): string | undefined => {
    if (val === undefined || val === null) {
      return undefined;
    }
    const trimmed = val.trim();
    if (trimmed === '' || trimmed === DOB_MASKED_PLACEHOLDER) {
      return undefined;
    }
    const parsed = dobDateSchema.safeParse(trimmed);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: issue.message,
        });
      }
      return z.NEVER;
    }
    return parsed.data;
  });

export const updatePolicySchema = z
  .object({
    policyNumber: z.string().trim().min(1, 'Policy number is required').max(64).optional(),
    policyholderName: z.string().trim().min(1, 'Policyholder name is required').max(200).optional(),
    policyholderDob: optionalPatchDobSchema.optional(),
    coverType: coverTypeSchema.optional(),
    excessAmount: nonNegativeMoneySchema.optional(),
  })
  .refine(
    (data) =>
      data.policyNumber !== undefined ||
      data.policyholderName !== undefined ||
      data.policyholderDob !== undefined ||
      data.coverType !== undefined ||
      data.excessAmount !== undefined,
    { message: 'At least one updatable policy field must be provided' },
  );

export const listPoliciesQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  coverType: coverTypeSchema.optional(),
  cursor: z
    .string()
    .trim()
    .max(256)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

// -----------------------------------------------------------------------------
// M3 Request Schemas (Claims List, Review & Policy Link)
// -----------------------------------------------------------------------------

const CLAIM_SORT_FIELDS = ['receivedAt', 'amountClaimed', 'acknowledgementDeadlineAt'] as const;
const SORT_DIRECTIONS = ['asc', 'desc'] as const;

export const listClaimsQuerySchema = z.object({
  status: claimStatusSchema.optional(),
  typeOfLoss: typeOfLossSchema.optional(),
  policyId: uuidV7Schema.optional(),
  extractionStatus: extractionStatusSchema.optional(),
  overdueOnly: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true')),
  q: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  sortBy: z.enum(CLAIM_SORT_FIELDS).default('receivedAt'),
  sortDir: z.enum(SORT_DIRECTIONS).default('desc'),
  cursor: z
    .string()
    .trim()
    .max(256)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

function nullableTrimmedString(maxLen: number) {
  return z
    .union([z.string().max(maxLen), z.null()])
    .transform((val) => {
      if (val === null) return null;
      const trimmed = val.trim();
      return trimmed.length === 0 ? null : trimmed;
    });
}

const nullableIsoDateSchema = z
  .union([z.string(), z.null()])
  .transform((val, ctx): string | null => {
    if (val === null) return null;
    const trimmed = val.trim();
    if (trimmed === '') return null;
    const parsed = isoDateSchema.safeParse(trimmed);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: issue.message,
        });
      }
      return z.NEVER;
    }
    return parsed.data;
  });

const nullableNonNegativeMoneySchema = z
  .union([z.string(), z.number(), z.null()])
  .transform((val, ctx): string | null => {
    if (val === null) return null;
    if (typeof val === 'string' && val.trim() === '') return null;
    const parsed = nonNegativeMoneySchema.safeParse(val);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: issue.message,
        });
      }
      return z.NEVER;
    }
    return parsed.data;
  });

export const patchClaimSchema = z
  .object({
    expectedVersion: z.number().int().min(1, 'expectedVersion must be a positive integer'),
    policyId: uuidV7Schema.nullable().optional(),
    policyNumberValue: nullableTrimmedString(64).optional(),
    policyholderNameValue: nullableTrimmedString(200).optional(),
    incidentDate: nullableIsoDateSchema.optional(),
    typeOfLoss: typeOfLossSchema.nullable().optional(),
    amountClaimed: nullableNonNegativeMoneySchema.optional(),
    description: nullableTrimmedString(10000).optional(),
  })
  .refine(
    (data) =>
      data.policyId !== undefined ||
      data.policyNumberValue !== undefined ||
      data.policyholderNameValue !== undefined ||
      data.incidentDate !== undefined ||
      data.typeOfLoss !== undefined ||
      data.amountClaimed !== undefined ||
      data.description !== undefined,
    { message: 'At least one editable claim field must be provided' },
  );
