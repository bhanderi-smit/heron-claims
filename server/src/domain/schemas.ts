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
import { isValidUuidV7 } from './uuid.js';

export const uuidV7Schema = z.string().refine(isValidUuidV7, {
  message: 'Must be a valid UUIDv7 string',
});

export const isoDateSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be an ISO date in YYYY-MM-DD format');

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
