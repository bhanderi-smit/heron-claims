import { extendZodWithOpenApi } from '@asteasolutions/zod-to-openapi';
import { z } from 'zod';

extendZodWithOpenApi(z);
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

const optionalIsoDateQuery = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined))
  .pipe(isoDateSchema.optional());

export const listClaimsQuerySchema = z
  .object({
    status: claimStatusSchema.optional(),
    approverId: uuidV7Schema.optional(),
    typeOfLoss: typeOfLossSchema.optional(),
    policyId: uuidV7Schema.optional(),
    extractionStatus: extractionStatusSchema.optional(),
    receivedFrom: optionalIsoDateQuery,
    receivedTo: optionalIsoDateQuery,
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
    page: z.coerce
      .number()
      .int('page must be an integer')
      .min(1, 'page must be between 1 and 100')
      .max(100, 'page must be between 1 and 100 (use cursor pagination for deeper navigation)')
      .optional(),
    pageSize: z.coerce
      .number()
      .int('pageSize must be an integer')
      .min(1, 'pageSize must be between 1 and 100')
      .max(100, 'pageSize must be between 1 and 100')
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.cursor !== undefined && data.page !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['page'],
        message: 'Cannot combine cursor and page parameters in the same request',
      });
    }
    if (data.receivedFrom && data.receivedTo && data.receivedFrom > data.receivedTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['receivedFrom'],
        message: 'receivedFrom must be on or before receivedTo',
      });
    }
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

// -----------------------------------------------------------------------------
// M4.1 Request Schemas (Ordered Approval Rules CRUD & Reorder)
// -----------------------------------------------------------------------------

const nonNegativeIntSchema = z.coerce
  .number()
  .int('Must be a whole number')
  .min(0, 'Must be greater than or equal to 0');

export const ruleConditionSchema = z
  .object({
    field: ruleFieldSchema,
    operator: ruleOperatorSchema,
    value: z.unknown(),
  })
  .transform((raw, ctx) => {
    const { field, operator, value } = raw;

    if (field === 'type_of_loss' || field === 'cover_type') {
      if (operator === 'GREATER_THAN' || operator === 'LESS_THAN') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['operator'],
          message: `Operator ${operator} is not valid for ${field}`,
        });
        return z.NEVER;
      }

      const enumSchema = field === 'type_of_loss' ? typeOfLossSchema : coverTypeSchema;

      if (operator === 'IS_ONE_OF') {
        const parsed = z.array(enumSchema).min(1, 'Provide at least one value').safeParse(value);
        if (!parsed.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['value'],
            message: parsed.error.issues[0]?.message ?? `Invalid ${field} values`,
          });
          return z.NEVER;
        }
        return { field, operator, value: Array.from(new Set(parsed.data)) };
      }

      const parsed = enumSchema.safeParse(value);
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['value'],
          message: `Invalid value for ${field}`,
        });
        return z.NEVER;
      }
      return { field, operator, value: parsed.data };
    }

    if (field === 'amount_claimed') {
      if (operator === 'IS_ONE_OF') {
        const parsed = z
          .array(nonNegativeMoneySchema)
          .min(1, 'Provide at least one amount')
          .safeParse(value);
        if (!parsed.success) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['value'],
            message: parsed.error.issues[0]?.message ?? 'Invalid amount values',
          });
          return z.NEVER;
        }
        return { field, operator, value: Array.from(new Set(parsed.data)) };
      }

      const parsed = nonNegativeMoneySchema.safeParse(value);
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['value'],
          message: parsed.error.issues[0]?.message ?? 'Invalid non-negative money amount',
        });
        return z.NEVER;
      }
      return { field, operator, value: parsed.data };
    }

    // days_from_incident_to_receipt
    if (operator === 'IS_ONE_OF') {
      const parsed = z
        .array(nonNegativeIntSchema)
        .min(1, 'Provide at least one day value')
        .safeParse(value);
      if (!parsed.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['value'],
          message: parsed.error.issues[0]?.message ?? 'Invalid day values',
        });
        return z.NEVER;
      }
      return { field, operator, value: Array.from(new Set(parsed.data)) };
    }

    const parsed = nonNegativeIntSchema.safeParse(value);
    if (!parsed.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['value'],
        message: parsed.error.issues[0]?.message ?? 'Must be a non-negative integer number of days',
      });
      return z.NEVER;
    }
    return { field, operator, value: parsed.data };
  });

const uniqueUuidArraySchema = z
  .array(uuidV7Schema)
  .transform((arr) => Array.from(new Set(arr)));

export const approvalRuleFullConfigSchema = z
  .object({
    name: z.string().trim().min(1, 'Rule name is required').max(150),
    priorityOrder: z.number().int().min(1).max(100000).optional(),
    isActive: z.boolean().default(true),
    combinator: ruleCombinatorSchema.default('AND'),
    conditions: z
      .array(ruleConditionSchema)
      .min(1, 'At least one condition is required')
      .max(20, 'At most 20 conditions are allowed'),
    outcomeType: ruleOutcomeTypeSchema,
    requiredApprovals: z.number().int().min(1).max(3).nullable().optional(),
    approverGroupType: approverGroupTypeSchema.nullable().optional(),
    approverUserIds: uniqueUuidArraySchema.nullable().optional(),
    priorityLevel: claimPrioritySchema.nullable().optional(),
    denyReason: z.string().trim().max(2000).nullable().optional(),
  })
  .superRefine((data, ctx) => {
    if (data.outcomeType === 'AUTO_DENY') {
      if (!data.denyReason || data.denyReason.trim().length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['denyReason'],
          message: 'Deny reason is required for AUTO_DENY rules',
        });
      }
      return;
    }

    // REQUIRE_APPROVAL
    if (data.requiredApprovals === undefined || data.requiredApprovals === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['requiredApprovals'],
        message: 'requiredApprovals (1–3) is required for REQUIRE_APPROVAL rules',
      });
    }
    if (!data.approverGroupType) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['approverGroupType'],
        message: 'approverGroupType is required for REQUIRE_APPROVAL rules',
      });
    }
    if (!data.priorityLevel) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['priorityLevel'],
        message: 'priorityLevel is required for REQUIRE_APPROVAL rules',
      });
    }
    if (data.approverGroupType === 'NAMED_USERS') {
      const ids = data.approverUserIds ?? [];
      if (ids.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['approverUserIds'],
          message: 'At least one approver user must be selected for NAMED_USERS rules',
        });
      } else if (
        data.requiredApprovals !== undefined &&
        data.requiredApprovals !== null &&
        ids.length < data.requiredApprovals
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['approverUserIds'],
          message: `NAMED_USERS rules require at least ${data.requiredApprovals} distinct approver user(s)`,
        });
      }
    }
  });

export const createApprovalRuleSchema = approvalRuleFullConfigSchema;

export const updateApprovalRuleSchema = z
  .object({
    name: z.string().trim().min(1, 'Rule name is required').max(150).optional(),
    priorityOrder: z.number().int().min(1).max(100000).optional(),
    isActive: z.boolean().optional(),
    combinator: ruleCombinatorSchema.optional(),
    conditions: z
      .array(ruleConditionSchema)
      .min(1, 'At least one condition is required')
      .max(20, 'At most 20 conditions are allowed')
      .optional(),
    outcomeType: ruleOutcomeTypeSchema.optional(),
    requiredApprovals: z.number().int().min(1).max(3).nullable().optional(),
    approverGroupType: approverGroupTypeSchema.nullable().optional(),
    approverUserIds: uniqueUuidArraySchema.nullable().optional(),
    priorityLevel: claimPrioritySchema.nullable().optional(),
    denyReason: z.string().trim().max(2000).nullable().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined ||
      data.priorityOrder !== undefined ||
      data.isActive !== undefined ||
      data.combinator !== undefined ||
      data.conditions !== undefined ||
      data.outcomeType !== undefined ||
      data.requiredApprovals !== undefined ||
      data.approverGroupType !== undefined ||
      data.approverUserIds !== undefined ||
      data.priorityLevel !== undefined ||
      data.denyReason !== undefined,
    { message: 'At least one field must be provided to update the approval rule' },
  );

export const reorderApprovalRulesSchema = z.object({
  ruleIds: z
    .array(uuidV7Schema)
    .min(1, 'ruleIds must contain at least one rule ID')
    .refine((ids) => new Set(ids).size === ids.length, {
      message: 'ruleIds must not contain duplicates',
    }),
});

// -----------------------------------------------------------------------------
// M4.2 Request Schemas (7-State Workflow Transitions & Reassignment)
// -----------------------------------------------------------------------------

const expectedVersionField = z
  .number()
  .int('expectedVersion must be a positive integer')
  .min(1, 'expectedVersion must be a positive integer');

export const acknowledgeClaimSchema = z.object({
  expectedVersion: expectedVersionField,
});

export const setSettlementSchema = z.object({
  expectedVersion: expectedVersionField,
  settlementAmount: nonNegativeMoneySchema,
});

export const approveClaimSchema = z.object({
  expectedVersion: expectedVersionField,
  comment: nullableTrimmedString(2000).optional(),
});

export const denyClaimSchema = z.object({
  expectedVersion: expectedVersionField,
  reason: z.string().trim().min(1, 'Denial reason is required').max(2000),
});

export const requestInfoSchema = z.object({
  expectedVersion: expectedVersionField,
  comment: z.string().trim().min(1, 'Information request comment is required').max(4000),
});

export const respondInfoSchema = z.object({
  expectedVersion: expectedVersionField,
  comment: z.string().trim().min(1, 'Response comment is required').max(4000),
});

export const reassignApproversSchema = z.object({
  expectedVersion: expectedVersionField,
  approverUserIds: z
    .array(uuidV7Schema)
    .min(1, 'At least one approver user must be selected')
    .transform((arr) => Array.from(new Set(arr))),
});

// -----------------------------------------------------------------------------
// M5.1 Request Schemas (Payments Ledger & Zero-Payable Settlement)
// -----------------------------------------------------------------------------

/**
 * Parses a decimal string or finite number (<= 2 decimal places) without rejecting <= 0
 * so payment handlers can return the exact domain error 422 INVALID_PAYMENT_AMOUNT (E10).
 */
export const decimalMoneyInputSchema = z
  .union([z.string(), z.number()])
  .transform((val, ctx): string => {
    try {
      return fromMinorUnits(toMinorUnits(val));
    } catch (err) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: err instanceof Error ? err.message : 'Invalid money amount',
      });
      return z.NEVER;
    }
  });

export const recordPaymentSchema = z.object({
  expectedVersion: expectedVersionField,
  amount: decimalMoneyInputSchema,
  paymentReference: z
    .string()
    .trim()
    .min(1, 'Payment reference is required')
    .max(120, 'Payment reference must be at most 120 characters'),
  paymentDate: isoDateSchema.optional(),
});

export const settleClaimSchema = z.object({
  expectedVersion: expectedVersionField,
});

// -----------------------------------------------------------------------------
// M6.1 Request Schemas (API Keys & Public Partner API /public/v1/*)
// -----------------------------------------------------------------------------

export const createApiKeySchema = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'API key name is required')
    .max(120, 'API key name must be at most 120 characters'),
  accessLevel: apiKeyAccessLevelSchema,
  rateLimitPerMin: z
    .number()
    .int('rateLimitPerMin must be a whole number')
    .min(1, 'rateLimitPerMin must be at least 1')
    .max(10000, 'rateLimitPerMin must be at most 10000')
    .optional(),
});

const isoDateTimeQuerySchema = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v && v.length > 0 ? v : undefined))
  .refine(
    (v) =>
      v === undefined ||
      (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(v) &&
        !Number.isNaN(Date.parse(v))),
    {
      message:
        'changedSince must be a valid ISO-8601 timestamp with timezone (e.g. 2026-12-16T00:00:00.000Z)',
    },
  );

export const publicListClaimsQuerySchema = z.object({
  status: claimStatusSchema.optional(),
  changedSince: isoDateTimeQuerySchema,
  cursor: z
    .string()
    .trim()
    .max(256)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const publicCreateClaimFieldsSchema = z.object({
  externalReference: z
    .union([z.string(), z.null(), z.undefined()])
    .transform((val, ctx): string | null => {
      if (val === undefined || val === null) {
        return null;
      }
      const trimmed = val.trim();
      if (trimmed.length === 0) {
        return null;
      }
      if (trimmed.length > 128) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'externalReference must be at most 128 characters',
        });
        return z.NEVER;
      }
      return trimmed;
    }),
});

export const publicRecordPaymentSchema = z
  .object({
    amount: decimalMoneyInputSchema.openapi({
      type: 'string',
      example: '250.00',
      description: 'Positive decimal payment amount (up to 2 decimal places)',
    }),
    paymentReference: z
      .string()
      .trim()
      .min(1, 'Payment reference is required')
      .max(120, 'Payment reference must be at most 120 characters')
      .openapi({ example: 'BACS-2026-99104' }),
    paymentDate: isoDateSchema.optional().openapi({
      example: '2026-12-16',
      description:
        'Optional YYYY-MM-DD payment date (defaults to today in organisation timezone; future dates rejected)',
    }),
  })
  .openapi('PublicRecordPaymentRequest');

// -----------------------------------------------------------------------------
// M6.2 Request Schemas (Webhooks CRUD & Admin Audit History)
// -----------------------------------------------------------------------------

export const createWebhookSchema = z.object({
  url: z
    .string()
    .trim()
    .min(1, 'Webhook URL is required')
    .max(2048, 'Webhook URL must be at most 2048 characters'),
  events: z
    .array(webhookEventSchema)
    .min(1, 'At least one webhook event must be selected')
    .transform((arr) => Array.from(new Set(arr))),
  isActive: z.boolean().optional().default(true),
});

export const updateWebhookSchema = z
  .object({
    url: z
      .string()
      .trim()
      .min(1, 'Webhook URL is required')
      .max(2048, 'Webhook URL must be at most 2048 characters')
      .optional(),
    events: z
      .array(webhookEventSchema)
      .min(1, 'At least one webhook event must be selected')
      .transform((arr) => Array.from(new Set(arr)))
      .optional(),
    isActive: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.url !== undefined || data.events !== undefined || data.isActive !== undefined,
    { message: 'At least one field must be provided to update the webhook' },
  );

export const listAuditLogsQuerySchema = z
  .object({
    entityType: auditEntityTypeSchema.optional(),
    entityId: z
      .string()
      .trim()
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined))
      .pipe(uuidV7Schema.optional()),
    from: optionalIsoDateQuery,
    to: optionalIsoDateQuery,
    cursor: z
      .string()
      .trim()
      .max(256)
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['from'],
        message: 'from date must be on or before to date',
      });
    }
  });

// -----------------------------------------------------------------------------
// M7.2 Request Schemas (Admin Reports & Async 200k CSV Exports)
// -----------------------------------------------------------------------------

export const reportSummaryQuerySchema = z
  .object({
    from: optionalIsoDateQuery,
    to: optionalIsoDateQuery,
  })
  .superRefine((data, ctx) => {
    if (data.from && data.to && data.from > data.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['from'],
        message: 'from date must be on or before to date',
      });
    }
  });

export const createClaimExportSchema = z
  .object({
    status: claimStatusSchema.optional(),
    approverId: uuidV7Schema.optional(),
    typeOfLoss: typeOfLossSchema.optional(),
    policyId: uuidV7Schema.optional(),
    extractionStatus: extractionStatusSchema.optional(),
    receivedFrom: optionalIsoDateQuery,
    receivedTo: optionalIsoDateQuery,
    overdueOnly: z
      .union([z.boolean(), z.enum(['true', 'false'])])
      .optional()
      .transform((v) => {
        if (v === undefined) return undefined;
        return typeof v === 'boolean' ? v : v === 'true';
      }),
    q: z
      .string()
      .trim()
      .max(200)
      .optional()
      .transform((v) => (v && v.length > 0 ? v : undefined)),
  })
  .superRefine((data, ctx) => {
    if (data.receivedFrom && data.receivedTo && data.receivedFrom > data.receivedTo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['receivedFrom'],
        message: 'receivedFrom must be on or before receivedTo',
      });
    }
  });

export type ClaimExportFilters = z.infer<typeof createClaimExportSchema>;

// -----------------------------------------------------------------------------
// Deferred Backlog Batch 1 Schemas (DEF-2 Webhook Deliveries & DEF-3 Extraction Retries)
// -----------------------------------------------------------------------------

export const listWebhookDeliveriesQuerySchema = z.object({
  status: webhookDeliveryStatusSchema.optional(),
  eventType: webhookEventSchema.optional(),
  cursor: z
    .string()
    .trim()
    .max(256)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const listExtractionFailuresQuerySchema = z.object({
  cursor: z
    .string()
    .trim()
    .max(256)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const retryExtractionSchema = z.object({
  expectedVersion: expectedVersionField.optional(),
});

// -----------------------------------------------------------------------------
// Deferred Backlog Batch 2 Schemas (DEF-1 Rule Preview & DEF-5 Claim Comments)
// -----------------------------------------------------------------------------

export const previewApprovalRuleSchema = z.object({
  combinator: ruleCombinatorSchema.default('AND'),
  conditions: z
    .array(ruleConditionSchema)
    .min(1, 'At least one condition is required')
    .max(20, 'At most 20 conditions are allowed'),
  outcomeType: ruleOutcomeTypeSchema.optional().default('REQUIRE_APPROVAL'),
  isActive: z.boolean().optional().default(true),
  priorityOrder: z.number().int().min(1).max(100000).optional(),
  editingRuleId: uuidV7Schema.optional(),
  statusScope: z.enum(['OPEN', 'ALL']).optional().default('OPEN'),
  sampleLimit: z.coerce.number().int().min(1).max(25).optional().default(10),
});

export const createClaimCommentSchema = z.object({
  body: z
    .string()
    .trim()
    .min(1, 'Comment body is required')
    .max(4000, 'Comment must be at most 4000 characters'),
  mentionedUserIds: z
    .array(uuidV7Schema)
    .max(20, 'At most 20 users can be mentioned in one comment')
    .optional()
    .default([])
    .transform((arr) => Array.from(new Set(arr))),
});

export const mentionableUsersQuerySchema = z.object({
  q: z
    .string()
    .trim()
    .max(150)
    .optional()
    .transform((v) => (v && v.length > 0 ? v : undefined)),
});
