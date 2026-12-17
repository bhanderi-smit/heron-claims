import { describe, expect, it } from 'vitest';
import {
  evaluateDraftRuleAgainstClaim,
  matchesApprovalRuleConditions,
  type EvaluableApprovalRule,
  type RuleEvaluationClaimContext,
} from '../../src/domain/approvalRules.js';
import { extractMentionedUsersFromText } from '../../src/domain/mentions.js';
import {
  createClaimCommentSchema,
  mentionableUsersQuerySchema,
  previewApprovalRuleSchema,
} from '../../src/domain/schemas.js';
import { generateUuidV7 } from '../../src/domain/uuid.js';

describe('DEF-1 & DEF-5 Unit Tests — Rule Preview & @Mentions', () => {
  describe('matchesApprovalRuleConditions & evaluateDraftRuleAgainstClaim', () => {
    const baseCtx: RuleEvaluationClaimContext = {
      amountClaimed: '2500.00',
      typeOfLoss: 'WATER_DAMAGE',
      coverType: 'HOME',
      receivedAt: new Date('2026-12-10T23:30:00.000Z'), // 2026-12-11 in Europe/Paris (+01:00), 2026-12-10 in UTC
      incidentDate: '2026-12-01',
      orgTimezone: 'Europe/London',
    };

    const higherPriorityRule: EvaluableApprovalRule = {
      id: generateUuidV7(),
      name: 'Rule #1 High Value',
      priorityOrder: 1,
      isActive: true,
      combinator: 'AND',
      conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '2000.00' }],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 2,
      approverGroupType: 'ALL_ADMINS',
      approverUserIds: null,
      priorityLevel: 'HIGH',
      denyReason: null,
    };

    it('matches exact minor-unit amounts, AND/OR combinators, and returns false when incidentDate is null', () => {
      expect(
        matchesApprovalRuleConditions(
          'AND',
          [
            { field: 'amount_claimed', operator: 'EQUALS', value: '2500.00' },
            { field: 'type_of_loss', operator: 'IS_ONE_OF', value: ['WATER_DAMAGE', 'FIRE'] },
            { field: 'cover_type', operator: 'DOES_NOT_EQUAL', value: 'LANDLORD' },
          ],
          baseCtx,
        ),
      ).toBe(true);

      // Minor-unit boundary precision
      expect(
        matchesApprovalRuleConditions(
          'AND',
          [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '2500.00' }],
          baseCtx,
        ),
      ).toBe(false);

      // Null incidentDate -> days_from_incident_to_receipt evaluates to false (E5)
      expect(
        matchesApprovalRuleConditions(
          'AND',
          [{ field: 'days_from_incident_to_receipt', operator: 'LESS_THAN', value: 100 }],
          { ...baseCtx, incidentDate: null },
        ),
      ).toBe(false);

      // Org timezone calendar-day boundary: 2026-12-10T23:30Z is Dec 10 in London (9d), Dec 11 in Paris (10d)
      expect(
        matchesApprovalRuleConditions(
          'AND',
          [{ field: 'days_from_incident_to_receipt', operator: 'EQUALS', value: 9 }],
          baseCtx,
        ),
      ).toBe(true);
      expect(
        matchesApprovalRuleConditions(
          'AND',
          [{ field: 'days_from_incident_to_receipt', operator: 'EQUALS', value: 10 }],
          { ...baseCtx, orgTimezone: 'Europe/Paris' },
        ),
      ).toBe(true);
    });

    it('distinguishes direct match + effective win vs shadowed by a higher-priority active rule', () => {
      const draftWater = {
        combinator: 'AND' as const,
        conditions: [{ field: 'type_of_loss' as const, operator: 'EQUALS' as const, value: 'WATER_DAMAGE' }],
      };

      // Claim £2,500 WATER_DAMAGE matches draft AND matches Rule #1 (> £2,000) -> shadowed
      const shadowed = evaluateDraftRuleAgainstClaim(draftWater, [higherPriorityRule], baseCtx);
      expect(shadowed.matched).toBe(true);
      expect(shadowed.wouldWin).toBe(false);
      expect(shadowed.shadowedByRule).toEqual({
        id: higherPriorityRule.id,
        name: 'Rule #1 High Value',
        priorityOrder: 1,
      });

      // Claim £1,500 WATER_DAMAGE matches draft and does NOT match Rule #1 -> effective win
      const winner = evaluateDraftRuleAgainstClaim(draftWater, [higherPriorityRule], {
        ...baseCtx,
        amountClaimed: '1500.00',
      });
      expect(winner.matched).toBe(true);
      expect(winner.wouldWin).toBe(true);
      expect(winner.shadowedByRule).toBeNull();

      // Claim £2,500 FIRE does not match draft -> matched=false
      const nonMatch = evaluateDraftRuleAgainstClaim(draftWater, [higherPriorityRule], {
        ...baseCtx,
        typeOfLoss: 'FIRE',
      });
      expect(nonMatch.matched).toBe(false);
      expect(nonMatch.wouldWin).toBe(false);
      expect(nonMatch.shadowedByRule).toBeNull();
    });
  });

  describe('extractMentionedUsersFromText', () => {
    const users = [
      { id: 'u-sarah', fullName: 'Sarah', email: 'sarah@org.test', role: 'HANDLER' as const },
      { id: 'u-sarah-b', fullName: 'Sarah Bennett', email: 'admin@org.test', role: 'ADMIN' as const },
      { id: 'u-hannah', fullName: 'Hannah Reid', email: 'adjuster@org.test', role: 'ADJUSTER' as const },
    ];

    it('extracts @email and longest-first @Full Name mentions without false overlaps', () => {
      const ids = extractMentionedUsersFromText(
        'Please review @Sarah Bennett, and cc @adjuster@org.test! Contact support@external.com.',
        users,
      );
      expect(ids).toContain('u-sarah-b');
      expect(ids).toContain('u-hannah');
      // Must NOT falsely match shorter prefix "Sarah" when "@Sarah Bennett" matched
      expect(ids).not.toContain('u-sarah');
    });

    it('matches case-insensitively and ignores plain emails without leading @', () => {
      const ids = extractMentionedUsersFromText(
        'Ping @SARAH BENNETT (admin@org.test) and @sarah.',
        users,
      );
      expect(ids).toEqual(expect.arrayContaining(['u-sarah-b', 'u-sarah']));
      expect(ids).toHaveLength(2);
    });

    it('returns empty array when no @ tokens or no matching users exist', () => {
      expect(extractMentionedUsersFromText('Normal comment without mentions.', users)).toEqual([]);
      expect(extractMentionedUsersFromText('Hello @Unknown Person!', users)).toEqual([]);
    });
  });

  describe('DEF-1 & DEF-5 Zod Request Schemas', () => {
    it('validates previewApprovalRuleSchema bounds and defaults', () => {
      const parsed = previewApprovalRuleSchema.parse({
        conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: 1500 }],
      });
      expect(parsed.combinator).toBe('AND');
      expect(parsed.statusScope).toBe('OPEN');
      expect(parsed.sampleLimit).toBe(10);
      expect(parsed.conditions[0]?.value).toBe('1500.00');

      expect(() =>
        previewApprovalRuleSchema.parse({
          conditions: [{ field: 'type_of_loss', operator: 'GREATER_THAN', value: 'FIRE' }],
        }),
      ).toThrow();

      expect(() =>
        previewApprovalRuleSchema.parse({
          conditions: [{ field: 'type_of_loss', operator: 'EQUALS', value: 'FIRE' }],
          sampleLimit: 50,
        }),
      ).toThrow();
    });

    it('validates createClaimCommentSchema and mentionableUsersQuerySchema', () => {
      const uid = generateUuidV7();
      const parsed = createClaimCommentSchema.parse({
        body: '  Checking policy coverage @Admin  ',
        mentionedUserIds: [uid, uid],
      });
      expect(parsed.body).toBe('Checking policy coverage @Admin');
      expect(parsed.mentionedUserIds).toEqual([uid]);

      expect(() => createClaimCommentSchema.parse({ body: '   ' })).toThrow();

      expect(mentionableUsersQuerySchema.parse({ q: '  sarah  ' }).q).toBe('sarah');
      expect(mentionableUsersQuerySchema.parse({ q: '   ' }).q).toBeUndefined();
    });
  });
});
