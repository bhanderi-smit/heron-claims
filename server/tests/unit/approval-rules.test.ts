import { describe, expect, it } from 'vitest';
import {
  calculateDaysFromIncidentToReceipt,
  DEFAULT_FALLBACK_RULE_NAME,
  evaluateApprovalRules,
  evaluateRuleCondition,
  localDateInTimezone,
  type EvaluableApprovalRule,
  type RuleEvaluationClaimContext,
} from '../../src/domain/approvalRules.js';
import { createApprovalRuleSchema } from '../../src/domain/schemas.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';

function makeContext(overrides: Partial<RuleEvaluationClaimContext> = {}): RuleEvaluationClaimContext {
  return {
    amountClaimed: '2145.00',
    typeOfLoss: 'WATER_DAMAGE',
    coverType: 'HOME',
    receivedAt: new Date('2026-12-01T10:00:00.000Z'),
    incidentDate: '2026-11-22',
    orgTimezone: 'Europe/London',
    ...overrides,
  };
}

function makeRule(overrides: Partial<EvaluableApprovalRule> = {}): EvaluableApprovalRule {
  return {
    id: generateUuidV7(),
    name: 'Test Rule',
    priorityOrder: 1,
    isActive: true,
    combinator: 'AND',
    conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '1000.00' }],
    outcomeType: 'REQUIRE_APPROVAL',
    requiredApprovals: 2,
    approverGroupType: 'ALL_ADJUSTERS',
    approverUserIds: null,
    priorityLevel: 'HIGH',
    denyReason: null,
    ...overrides,
  };
}

describe('M4.1 Unit — Deterministic Ordered Approval Rule Engine', () => {
  it('computes days_from_incident_to_receipt using calendar days in org.timezone (clamped >= 0, null -> null)', () => {
    // 2026-11-22T23:30:00Z is still 2026-11-22 in Europe/London (UTC+0) and America/New_York (UTC-5),
    // but 2026-11-23 in Europe/Berlin (UTC+1)
    const lateUtc = new Date('2026-11-22T23:30:00.000Z');
    expect(localDateInTimezone(lateUtc, 'Europe/London')).toBe('2026-11-22');
    expect(localDateInTimezone(lateUtc, 'Europe/Berlin')).toBe('2026-11-23');
    expect(localDateInTimezone(lateUtc, 'America/New_York')).toBe('2026-11-22');

    // Includes weekends (Sat Nov 28 & Sun Nov 29 counted as calendar days): Dec 1 - Nov 22 = 9 days
    expect(
      calculateDaysFromIncidentToReceipt(
        new Date('2026-12-01T10:00:00.000Z'),
        '2026-11-22',
        'Europe/London',
      ),
    ).toBe(9);

    // Timezone boundary shifts calendar day count by +1 in Europe/Berlin
    expect(calculateDaysFromIncidentToReceipt(lateUtc, '2026-11-20', 'Europe/London')).toBe(2);
    expect(calculateDaysFromIncidentToReceipt(lateUtc, '2026-11-20', 'Europe/Berlin')).toBe(3);

    // Incident date after receipt date clamps to 0
    expect(
      calculateDaysFromIncidentToReceipt(
        new Date('2026-11-20T10:00:00.000Z'),
        '2026-11-25',
        'Europe/London',
      ),
    ).toBe(0);

    // Missing incident date returns null
    expect(
      calculateDaysFromIncidentToReceipt(new Date('2026-12-01T10:00:00.000Z'), null, 'Europe/London'),
    ).toBeNull();
  });

  it('evaluates all 5 operators across all 4 fields with exact minor-unit precision', () => {
    const ctx = makeContext({
      amountClaimed: '1000.01',
      typeOfLoss: 'THEFT',
      coverType: 'CONTENTS',
      receivedAt: new Date('2026-12-01T10:00:00.000Z'),
      incidentDate: '2026-11-21', // 10 days
    });

    // amount_claimed (minor units)
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'EQUALS', value: '1000.01' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'DOES_NOT_EQUAL', value: '1000.00' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'GREATER_THAN', value: '1000.00' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'GREATER_THAN', value: '1000.01' }, ctx)).toBe(false);
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'LESS_THAN', value: '1000.02' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'IS_ONE_OF', value: ['500.00', '1000.01'] }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'amount_claimed', operator: 'IS_ONE_OF', value: ['500.00', '1000.00'] }, ctx)).toBe(false);

    // type_of_loss
    expect(evaluateRuleCondition({ field: 'type_of_loss', operator: 'EQUALS', value: 'THEFT' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'type_of_loss', operator: 'DOES_NOT_EQUAL', value: 'FIRE' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'type_of_loss', operator: 'IS_ONE_OF', value: ['THEFT', 'FIRE'] }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'type_of_loss', operator: 'IS_ONE_OF', value: ['STORM', 'FIRE'] }, ctx)).toBe(false);

    // cover_type
    expect(evaluateRuleCondition({ field: 'cover_type', operator: 'EQUALS', value: 'CONTENTS' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'cover_type', operator: 'DOES_NOT_EQUAL', value: 'HOME' }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'cover_type', operator: 'IS_ONE_OF', value: ['HOME', 'CONTENTS'] }, ctx)).toBe(true);

    // days_from_incident_to_receipt (10 days)
    expect(evaluateRuleCondition({ field: 'days_from_incident_to_receipt', operator: 'EQUALS', value: 10 }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'days_from_incident_to_receipt', operator: 'DOES_NOT_EQUAL', value: 9 }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'days_from_incident_to_receipt', operator: 'GREATER_THAN', value: 9 }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'days_from_incident_to_receipt', operator: 'GREATER_THAN', value: 10 }, ctx)).toBe(false);
    expect(evaluateRuleCondition({ field: 'days_from_incident_to_receipt', operator: 'LESS_THAN', value: 11 }, ctx)).toBe(true);
    expect(evaluateRuleCondition({ field: 'days_from_incident_to_receipt', operator: 'IS_ONE_OF', value: [5, 10, 15] }, ctx)).toBe(true);
  });

  it('evaluates null incident_date and null claim fields to false for all operators (E5)', () => {
    const nullCtx = makeContext({
      amountClaimed: null,
      typeOfLoss: null,
      coverType: null,
      incidentDate: null,
    });

    for (const op of ['EQUALS', 'DOES_NOT_EQUAL', 'GREATER_THAN', 'LESS_THAN', 'IS_ONE_OF'] as const) {
      expect(
        evaluateRuleCondition(
          {
            field: 'days_from_incident_to_receipt',
            operator: op,
            value: op === 'IS_ONE_OF' ? [0, 10] : 10,
          },
          nullCtx,
        ),
      ).toBe(false);

      expect(
        evaluateRuleCondition(
          {
            field: 'amount_claimed',
            operator: op,
            value: op === 'IS_ONE_OF' ? ['0.00', '100.00'] : '100.00',
          },
          nullCtx,
        ),
      ).toBe(false);
    }

    expect(evaluateRuleCondition({ field: 'type_of_loss', operator: 'DOES_NOT_EQUAL', value: 'FIRE' }, nullCtx)).toBe(false);
    expect(evaluateRuleCondition({ field: 'cover_type', operator: 'DOES_NOT_EQUAL', value: 'HOME' }, nullCtx)).toBe(false);
  });

  it('enforces AND/OR combinators, priority ordering (first match wins), inactive skipping, AUTO_DENY, and fallback', () => {
    const namedUserA = generateUuidV7();
    const namedUserB = generateUuidV7();

    const inactiveTopRule = makeRule({
      id: generateUuidV7(),
      name: 'Inactive Auto-Deny',
      priorityOrder: 1,
      isActive: false,
      outcomeType: 'AUTO_DENY',
      denyReason: 'Should be skipped',
      conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '0.00' }],
    });

    const autoDenyLateRule = makeRule({
      id: generateUuidV7(),
      name: 'Late Notification Auto-Deny',
      priorityOrder: 2,
      isActive: true,
      combinator: 'AND',
      conditions: [{ field: 'days_from_incident_to_receipt', operator: 'GREATER_THAN', value: 365 }],
      outcomeType: 'AUTO_DENY',
      requiredApprovals: null,
      approverGroupType: null,
      priorityLevel: null,
      denyReason: 'Reported more than 365 days after incident',
    });

    const highRiskOrRule = makeRule({
      id: generateUuidV7(),
      name: 'High Value or Landlord',
      priorityOrder: 3,
      isActive: true,
      combinator: 'OR',
      conditions: [
        { field: 'amount_claimed', operator: 'GREATER_THAN', value: '5000.00' },
        { field: 'cover_type', operator: 'EQUALS', value: 'LANDLORD' },
      ],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 2,
      approverGroupType: 'NAMED_USERS',
      approverUserIds: [namedUserA, namedUserB],
      priorityLevel: 'URGENT',
    });

    const generalWaterRule = makeRule({
      id: generateUuidV7(),
      name: 'Water Damage Standard',
      priorityOrder: 4,
      isActive: true,
      combinator: 'AND',
      conditions: [
        { field: 'type_of_loss', operator: 'EQUALS', value: 'WATER_DAMAGE' },
        { field: 'amount_claimed', operator: 'GREATER_THAN', value: '1000.00' },
      ],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 1,
      approverGroupType: 'ALL_ADMINS',
      priorityLevel: 'HIGH',
    });

    // Pass unsorted array to prove evaluator sorts ascending by priorityOrder
    const rules = [generalWaterRule, highRiskOrRule, autoDenyLateRule, inactiveTopRule];

    // 1. Auto-deny wins first (skips inactive #1)
    const lateResult = evaluateApprovalRules(
      rules,
      makeContext({
        receivedAt: new Date('2026-12-01T10:00:00.000Z'),
        incidentDate: '2025-01-01',
      }),
    );
    expect(lateResult).toMatchObject({
      matchedRuleId: autoDenyLateRule.id,
      matchedRuleNameSnapshot: 'Late Notification Auto-Deny',
      outcomeType: 'AUTO_DENY',
      denyReason: 'Reported more than 365 days after incident',
      isDefaultFallback: false,
    });

    // 2. OR rule (#3) wins before #4 even though both match
    const landlordWaterResult = evaluateApprovalRules(
      rules,
      makeContext({ coverType: 'LANDLORD', typeOfLoss: 'WATER_DAMAGE', amountClaimed: '2000.00' }),
    );
    expect(landlordWaterResult).toMatchObject({
      matchedRuleId: highRiskOrRule.id,
      matchedRuleNameSnapshot: 'High Value or Landlord',
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovalsCount: 2,
      approverGroupType: 'NAMED_USERS',
      approverUserIds: [namedUserA, namedUserB],
      priority: 'URGENT',
      isDefaultFallback: false,
    });

    // 3. AND rule (#4) matches when both conditions hold
    const homeWaterResult = evaluateApprovalRules(
      rules,
      makeContext({ coverType: 'HOME', typeOfLoss: 'WATER_DAMAGE', amountClaimed: '2000.00' }),
    );
    expect(homeWaterResult).toMatchObject({
      matchedRuleId: generalWaterRule.id,
      matchedRuleNameSnapshot: 'Water Damage Standard',
      requiredApprovalsCount: 1,
      approverGroupType: 'ALL_ADMINS',
      priority: 'HIGH',
    });

    // 4. Default fallback when 0 rules match
    const fallbackResult = evaluateApprovalRules(
      rules,
      makeContext({ coverType: 'HOME', typeOfLoss: 'THEFT', amountClaimed: '500.00' }),
    );
    expect(fallbackResult).toEqual({
      matchedRuleId: null,
      matchedRuleNameSnapshot: DEFAULT_FALLBACK_RULE_NAME,
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovalsCount: 1,
      approverGroupType: 'ALL_ADJUSTERS',
      approverUserIds: [],
      priority: 'NORMAL',
      denyReason: null,
      isDefaultFallback: true,
    });
  });

  it('validates rule schema constraints (enum operators, NAMED_USERS count, AUTO_DENY reason)', () => {
    // Reject GREATER_THAN on enum field
    const badOp = createApprovalRuleSchema.safeParse({
      name: 'Invalid Enum Op',
      combinator: 'AND',
      conditions: [{ field: 'type_of_loss', operator: 'GREATER_THAN', value: 'FIRE' }],
      outcomeType: 'AUTO_DENY',
      denyReason: 'Invalid',
    });
    expect(badOp.success).toBe(false);

    // Reject NAMED_USERS with fewer users than requiredApprovals
    const tooFewNamed = createApprovalRuleSchema.safeParse({
      name: 'Insufficient Named Users',
      combinator: 'AND',
      conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '500.00' }],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 2,
      approverGroupType: 'NAMED_USERS',
      approverUserIds: [generateUuidV7()],
      priorityLevel: 'HIGH',
    });
    expect(tooFewNamed.success).toBe(false);

    // Reject AUTO_DENY without denyReason
    const missingDenyReason = createApprovalRuleSchema.safeParse({
      name: 'No Reason',
      combinator: 'AND',
      conditions: [{ field: 'cover_type', operator: 'EQUALS', value: 'LANDLORD' }],
      outcomeType: 'AUTO_DENY',
      denyReason: '   ',
    });
    expect(missingDenyReason.success).toBe(false);
  });
});
