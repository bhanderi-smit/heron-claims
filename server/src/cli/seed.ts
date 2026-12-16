import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RowDataPacket } from 'mysql2/promise';
import { hashPassword } from '../api/auth/password.js';
import { calculateAcknowledgementDeadline } from '../domain/deadlines.js';
import type {
  ApproverGroupType,
  ClaimPriority,
  ClaimStatus,
  CoverType,
  RuleCombinator,
  RuleOutcomeType,
  TypeOfLoss,
  UserRole,
} from '../domain/enums.js';
import { calculateAmountPayable, fromMinorUnits, toMinorUnits } from '../domain/money.js';
import { generateUuidV7 } from '../domain/uuid.js';
import { closeDbPool, getDbPool } from '../infra/db.js';
import { buildClaimPdfS3Key, closeS3Client, putObjectBuffer } from '../infra/s3.js';
import { resolveSamplePdfBuffer, type SamplePdfFilename } from './seedShared.js';

interface IdRow extends RowDataPacket {
  id: string;
}

interface SeedUserSpec {
  email: string;
  fullName: string;
  role: UserRole;
  timezone: string;
}

interface SeedPolicySpec {
  policyNumber: string;
  policyholderName: string;
  policyholderDob: string;
  coverType: CoverType;
  excessAmount: string;
}

interface SeedOrgSpec {
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  acknowledgementBusinessDays: number;
  users: SeedUserSpec[];
  policies: SeedPolicySpec[];
}

interface SeedRuleSpec {
  name: string;
  priorityOrder: number;
  combinator: RuleCombinator;
  conditions: Array<{
    field: 'amount_claimed' | 'type_of_loss' | 'cover_type' | 'days_from_incident_to_receipt';
    operator: 'EQUALS' | 'DOES_NOT_EQUAL' | 'GREATER_THAN' | 'LESS_THAN' | 'IS_ONE_OF';
    value: string | number | string[] | number[];
  }>;
  outcomeType: RuleOutcomeType;
  requiredApprovals: number | null;
  approverGroupType: ApproverGroupType | null;
  approverUserEmails: string[] | null;
  priorityLevel: ClaimPriority | null;
  denyReason: string | null;
}

interface SeedClaimSpec {
  claimReference: string;
  policyNumber: string | null;
  status: ClaimStatus;
  priority: ClaimPriority | null;
  sampleFile: SamplePdfFilename;
  daysAgoReceived: number;
  acknowledgedAfterDays?: number;
  acknowledgedByEmail?: string;
  markOverdueNotified?: boolean;
  incidentDate: string;
  typeOfLoss: TypeOfLoss;
  amountClaimed: string;
  description: string;
  matchedRuleName?: string | null;
  requiredApprovalsCount?: number;
  approverGroupType?: ApproverGroupType | null;
  assignedApproverEmails?: string[];
  assessmentCycle?: number;
  settlementAmount?: string | null;
  approvedByEmails?: string[];
  approvedAfterDays?: number;
  deniedReason?: string | null;
  deniedByEmail?: string;
  infoRequestComment?: string;
  infoRequestByEmail?: string;
  payments?: Array<{
    amount: string;
    paymentDate: string;
    paymentReference: string;
    daysAfterReceived: number;
  }>;
  settledAfterDays?: number;
}

export const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD || 'HeronDemo123!';

const SEED_ORGS: SeedOrgSpec[] = [
  {
    name: 'Heron Home UK',
    slug: 'heron-home-uk',
    timezone: 'Europe/London',
    currency: 'GBP',
    acknowledgementBusinessDays: 5,
    users: [
      {
        email: 'admin@heronhome.test',
        fullName: 'Sarah Bennett',
        role: 'ADMIN',
        timezone: 'Europe/London',
      },
      {
        email: 'handler@heronhome.test',
        fullName: 'James Carter',
        role: 'HANDLER',
        timezone: 'Europe/London',
      },
      {
        email: 'adjuster@heronhome.test',
        fullName: 'Hannah Reid',
        role: 'ADJUSTER',
        timezone: 'Europe/London',
      },
      {
        email: 'adjuster2@heronhome.test',
        fullName: 'Liam Brooks',
        role: 'ADJUSTER',
        timezone: 'Europe/London',
      },
    ],
    policies: [
      {
        policyNumber: 'HH-3318402',
        policyholderName: 'Helen Marsh',
        policyholderDob: '1978-06-14',
        coverType: 'HOME',
        excessAmount: '250.00',
      },
      {
        policyNumber: 'CT-4471209',
        policyholderName: 'Tom Whitaker',
        policyholderDob: '1989-11-03',
        coverType: 'CONTENTS',
        excessAmount: '150.00',
      },
      {
        policyNumber: 'LL-5590034',
        policyholderName: 'Priya Nair',
        policyholderDob: '1983-02-21',
        coverType: 'LANDLORD',
        excessAmount: '500.00',
      },
    ],
  },
  {
    name: 'Merlin Property Insurance',
    slug: 'merlin-property-insurance',
    timezone: 'America/New_York',
    currency: 'USD',
    acknowledgementBusinessDays: 3,
    users: [
      {
        email: 'admin@merlinproperty.test',
        fullName: 'David Brooks',
        role: 'ADMIN',
        timezone: 'America/New_York',
      },
      {
        email: 'handler@merlinproperty.test',
        fullName: 'Chloe Patel',
        role: 'HANDLER',
        timezone: 'America/New_York',
      },
      {
        email: 'adjuster@merlinproperty.test',
        fullName: 'Marcus Grant',
        role: 'ADJUSTER',
        timezone: 'America/New_York',
      },
    ],
    policies: [
      {
        policyNumber: 'HH-9012345',
        policyholderName: 'Eleanor Vance',
        policyholderDob: '1974-09-28',
        coverType: 'HOME',
        excessAmount: '300.00',
      },
      {
        policyNumber: 'CT-9023456',
        policyholderName: 'Nathaniel Cole',
        policyholderDob: '1986-04-17',
        coverType: 'CONTENTS',
        excessAmount: '200.00',
      },
      {
        policyNumber: 'LL-9034567',
        policyholderName: 'Olivia Reyes',
        policyholderDob: '1980-12-05',
        coverType: 'LANDLORD',
        excessAmount: '500.00',
      },
    ],
  },
];

const SEED_RULES_BY_SLUG: Record<string, SeedRuleSpec[]> = {
  'heron-home-uk': [
    {
      name: 'Auto-Deny Late Minor Claims (>180 days)',
      priorityOrder: 1,
      combinator: 'AND',
      conditions: [
        { field: 'days_from_incident_to_receipt', operator: 'GREATER_THAN', value: 180 },
        { field: 'amount_claimed', operator: 'LESS_THAN', value: '250.00' },
      ],
      outcomeType: 'AUTO_DENY',
      requiredApprovals: null,
      approverGroupType: null,
      approverUserEmails: null,
      priorityLevel: null,
      denyReason: 'Claim reported more than 180 days after incident for a minor amount under £250.',
    },
    {
      name: 'High-Value or Fire Dual Approval',
      priorityOrder: 2,
      combinator: 'OR',
      conditions: [
        { field: 'amount_claimed', operator: 'GREATER_THAN', value: '10000.00' },
        { field: 'type_of_loss', operator: 'EQUALS', value: 'FIRE' },
      ],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 2,
      approverGroupType: 'NAMED_USERS',
      approverUserEmails: [
        'adjuster@heronhome.test',
        'adjuster2@heronhome.test',
        'admin@heronhome.test',
      ],
      priorityLevel: 'URGENT',
      denyReason: null,
    },
    {
      name: 'Home & Landlord Water/Storm Review',
      priorityOrder: 3,
      combinator: 'AND',
      conditions: [
        { field: 'cover_type', operator: 'IS_ONE_OF', value: ['HOME', 'LANDLORD'] },
        { field: 'type_of_loss', operator: 'IS_ONE_OF', value: ['WATER_DAMAGE', 'STORM'] },
      ],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 1,
      approverGroupType: 'ALL_ADJUSTERS',
      approverUserEmails: null,
      priorityLevel: 'HIGH',
      denyReason: null,
    },
  ],
  'merlin-property-insurance': [
    {
      name: 'US High-Value Property Review',
      priorityOrder: 1,
      combinator: 'AND',
      conditions: [{ field: 'amount_claimed', operator: 'GREATER_THAN', value: '5000.00' }],
      outcomeType: 'REQUIRE_APPROVAL',
      requiredApprovals: 1,
      approverGroupType: 'ALL_ADJUSTERS',
      approverUserEmails: null,
      priorityLevel: 'HIGH',
      denyReason: null,
    },
  ],
};

function addDays(base: Date, days: number): Date {
  return new Date(base.getTime() + days * 86_400_000);
}

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function buildDemoClaimsForSlug(slug: string, now: Date): SeedClaimSpec[] {
  if (slug === 'heron-home-uk') {
    return [
      {
        claimReference: 'CLM-DEMO-UK-001',
        policyNumber: 'HH-3318402',
        status: 'REPORTED',
        priority: null,
        sampleFile: 'sample-1.pdf',
        daysAgoReceived: 1,
        incidentDate: toIsoDate(addDays(now, -4)),
        typeOfLoss: 'WATER_DAMAGE',
        amountClaimed: '2145.00',
        description:
          'Pipe burst under kitchen sink causing damage to lower cabinets and oak floorboards.',
      },
      {
        claimReference: 'CLM-DEMO-UK-002',
        policyNumber: 'CT-4471209',
        status: 'REPORTED',
        priority: null,
        sampleFile: 'sample-2.pdf',
        daysAgoReceived: 14,
        markOverdueNotified: true,
        incidentDate: toIsoDate(addDays(now, -18)),
        typeOfLoss: 'THEFT',
        amountClaimed: '1320.00',
        description:
          'Locked rear garden shed forced open overnight and commuter bicycle taken.',
      },
      {
        claimReference: 'CLM-DEMO-UK-003',
        policyNumber: 'HH-3318402',
        status: 'IN_ASSESSMENT',
        priority: 'HIGH',
        sampleFile: 'sample-1.pdf',
        daysAgoReceived: 6,
        acknowledgedAfterDays: 1,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -10)),
        typeOfLoss: 'WATER_DAMAGE',
        amountClaimed: '3450.00',
        description:
          'Radiator valve failure in upstairs hallway damaged landing carpet and ceiling plaster below.',
        matchedRuleName: 'Home & Landlord Water/Storm Review',
        requiredApprovalsCount: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        assessmentCycle: 1,
      },
      {
        claimReference: 'CLM-DEMO-UK-004',
        policyNumber: 'LL-5590034',
        status: 'IN_ASSESSMENT',
        priority: 'URGENT',
        sampleFile: 'sample-3.pdf',
        daysAgoReceived: 8,
        acknowledgedAfterDays: 1,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -12)),
        typeOfLoss: 'FIRE',
        amountClaimed: '14800.00',
        description:
          'Electrical fault in utility room dryer caused localised smoke and fire damage to wall units.',
        matchedRuleName: 'High-Value or Fire Dual Approval',
        requiredApprovalsCount: 2,
        approverGroupType: 'NAMED_USERS',
        assignedApproverEmails: [
          'adjuster@heronhome.test',
          'adjuster2@heronhome.test',
          'admin@heronhome.test',
        ],
        assessmentCycle: 1,
        settlementAmount: '13950.00',
        approvedByEmails: ['adjuster2@heronhome.test'],
        approvedAfterDays: 3,
      },
      {
        claimReference: 'CLM-DEMO-UK-005',
        policyNumber: 'CT-4471209',
        status: 'INFORMATION_REQUESTED',
        priority: 'NORMAL',
        sampleFile: 'sample-2.pdf',
        daysAgoReceived: 11,
        acknowledgedAfterDays: 2,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -16)),
        typeOfLoss: 'THEFT',
        amountClaimed: '1890.00',
        description: 'Bicycle and cycling accessories stolen from secured outbuilding.',
        matchedRuleName: 'Default: 1 Adjuster (Normal)',
        requiredApprovalsCount: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        assessmentCycle: 1,
        infoRequestComment:
          'Please provide the police crime reference number and purchase receipt for the bicycle.',
        infoRequestByEmail: 'adjuster@heronhome.test',
      },
      {
        claimReference: 'CLM-DEMO-UK-006',
        policyNumber: 'LL-5590034',
        status: 'DENIED',
        priority: 'NORMAL',
        sampleFile: 'sample-3.pdf',
        daysAgoReceived: 20,
        acknowledgedAfterDays: 2,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -25)),
        typeOfLoss: 'ACCIDENTAL_DAMAGE',
        amountClaimed: '785.40',
        description: 'Wear and tear hairline cracking on exterior garden wall.',
        matchedRuleName: 'Default: 1 Adjuster (Normal)',
        requiredApprovalsCount: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        assessmentCycle: 1,
        deniedReason: 'Gradual wear and tear is excluded under standard landlord buildings cover.',
        deniedByEmail: 'adjuster@heronhome.test',
      },
      {
        claimReference: 'CLM-DEMO-UK-007',
        policyNumber: 'HH-3318402',
        status: 'APPROVED',
        priority: 'HIGH',
        sampleFile: 'sample-1.pdf',
        daysAgoReceived: 16,
        acknowledgedAfterDays: 1,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -21)),
        typeOfLoss: 'WATER_DAMAGE',
        amountClaimed: '2145.00',
        description: 'Dishwasher hose split causing water ingress beneath kitchen flooring.',
        matchedRuleName: 'Home & Landlord Water/Storm Review',
        requiredApprovalsCount: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        assessmentCycle: 1,
        settlementAmount: '2145.00',
        approvedByEmails: ['adjuster@heronhome.test'],
        approvedAfterDays: 4,
      },
      {
        claimReference: 'CLM-DEMO-UK-008',
        policyNumber: 'CT-4471209',
        status: 'PARTLY_PAID',
        priority: 'NORMAL',
        sampleFile: 'sample-2.pdf',
        daysAgoReceived: 28,
        acknowledgedAfterDays: 2,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -32)),
        typeOfLoss: 'THEFT',
        amountClaimed: '1320.00',
        description: 'Locked shed broken into and road bicycle stolen; verified police report.',
        matchedRuleName: 'Default: 1 Adjuster (Normal)',
        requiredApprovalsCount: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        assessmentCycle: 1,
        settlementAmount: '1320.00',
        approvedByEmails: ['adjuster@heronhome.test'],
        approvedAfterDays: 5,
        payments: [
          {
            amount: '500.00',
            paymentDate: toIsoDate(addDays(now, -18)),
            paymentReference: 'BACS-DEMO-UK-001',
            daysAfterReceived: 10,
          },
        ],
      },
      {
        claimReference: 'CLM-DEMO-UK-009',
        policyNumber: 'LL-5590034',
        status: 'SETTLED',
        priority: 'NORMAL',
        sampleFile: 'sample-3.pdf',
        daysAgoReceived: 42,
        acknowledgedAfterDays: 1,
        acknowledgedByEmail: 'handler@heronhome.test',
        incidentDate: toIsoDate(addDays(now, -46)),
        typeOfLoss: 'ACCIDENTAL_DAMAGE',
        amountClaimed: '785.40',
        description:
          'Tenant accidentally cracked induction hob glass during tenancy; contractor invoice verified.',
        matchedRuleName: 'Default: 1 Adjuster (Normal)',
        requiredApprovalsCount: 1,
        approverGroupType: 'ALL_ADJUSTERS',
        assessmentCycle: 1,
        settlementAmount: '785.40',
        approvedByEmails: ['adjuster@heronhome.test'],
        approvedAfterDays: 4,
        payments: [
          {
            amount: '285.40',
            paymentDate: toIsoDate(addDays(now, -30)),
            paymentReference: 'BACS-DEMO-UK-002',
            daysAfterReceived: 12,
          },
        ],
        settledAfterDays: 12,
      },
    ];
  }

  return [
    {
      claimReference: 'CLM-DEMO-US-001',
      policyNumber: 'HH-9012345',
      status: 'REPORTED',
      priority: null,
      sampleFile: 'sample-1.pdf',
      daysAgoReceived: 1,
      incidentDate: toIsoDate(addDays(now, -3)),
      typeOfLoss: 'STORM',
      amountClaimed: '4200.00',
      description: 'High winds lifted roof shingles above garage causing rainwater leak.',
    },
    {
      claimReference: 'CLM-DEMO-US-002',
      policyNumber: 'CT-9023456',
      status: 'IN_ASSESSMENT',
      priority: 'HIGH',
      sampleFile: 'sample-2.pdf',
      daysAgoReceived: 5,
      acknowledgedAfterDays: 1,
      acknowledgedByEmail: 'handler@merlinproperty.test',
      incidentDate: toIsoDate(addDays(now, -9)),
      typeOfLoss: 'THEFT',
      amountClaimed: '6150.00',
      description: 'Electronics and sports equipment stolen from secured residential garage.',
      matchedRuleName: 'US High-Value Property Review',
      requiredApprovalsCount: 1,
      approverGroupType: 'ALL_ADJUSTERS',
      assessmentCycle: 1,
    },
    {
      claimReference: 'CLM-DEMO-US-003',
      policyNumber: 'LL-9034567',
      status: 'SETTLED',
      priority: 'NORMAL',
      sampleFile: 'sample-3.pdf',
      daysAgoReceived: 30,
      acknowledgedAfterDays: 1,
      acknowledgedByEmail: 'handler@merlinproperty.test',
      incidentDate: toIsoDate(addDays(now, -34)),
      typeOfLoss: 'ACCIDENTAL_DAMAGE',
      amountClaimed: '1450.00',
      description: 'Accidental glass patio door shatter at rental unit; replacement settled.',
      matchedRuleName: 'Default: 1 Adjuster (Normal)',
      requiredApprovalsCount: 1,
      approverGroupType: 'ALL_ADJUSTERS',
      assessmentCycle: 1,
      settlementAmount: '1450.00',
      approvedByEmails: ['adjuster@merlinproperty.test'],
      approvedAfterDays: 5,
      payments: [
        {
          amount: '950.00',
          paymentDate: toIsoDate(addDays(now, -20)),
          paymentReference: 'ACH-DEMO-US-001',
          daysAfterReceived: 10,
        },
      ],
      settledAfterDays: 10,
    },
  ];
}

export interface StandardSeedSummary {
  orgsCreated: number;
  usersCreated: number;
  policiesCreated: number;
  rulesCreated: number;
  claimsCreated: number;
}

export async function runStandardSeed(options: { closeConnections?: boolean } = {}): Promise<StandardSeedSummary> {
  const { closeConnections = true } = options;
  const pool = getDbPool();
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const now = new Date();

  const sampleBuffers: Record<SamplePdfFilename, Buffer> = {
    'sample-1.pdf': resolveSamplePdfBuffer('sample-1.pdf'),
    'sample-2.pdf': resolveSamplePdfBuffer('sample-2.pdf'),
    'sample-3.pdf': resolveSamplePdfBuffer('sample-3.pdf'),
  };

  let orgsCreated = 0;
  let usersCreated = 0;
  let policiesCreated = 0;
  let rulesCreated = 0;
  let claimsCreated = 0;

  try {
    for (const orgSpec of SEED_ORGS) {
      const [existingOrgs] = await pool.execute<IdRow[]>(
        `SELECT id FROM organisations WHERE slug = ? LIMIT 1`,
        [orgSpec.slug],
      );

      let orgId = existingOrgs[0]?.id;
      if (!orgId) {
        orgId = generateUuidV7();
        await pool.execute(
          `INSERT INTO organisations (
             id, name, slug, timezone, currency, acknowledgement_business_days, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            orgId,
            orgSpec.name,
            orgSpec.slug,
            orgSpec.timezone,
            orgSpec.currency,
            orgSpec.acknowledgementBusinessDays,
            now,
            now,
          ],
        );
        orgsCreated++;
      }

      const userIdByEmail = new Map<string, string>();
      let adminUserId: string | null = null;
      let handlerUserId: string | null = null;

      for (const userSpec of orgSpec.users) {
        const email = userSpec.email.toLowerCase();
        const [existingUsers] = await pool.execute<IdRow[]>(
          `SELECT id FROM users WHERE email = ? LIMIT 1`,
          [email],
        );

        let userId = existingUsers[0]?.id;
        if (!userId) {
          userId = generateUuidV7();
          await pool.execute(
            `INSERT INTO users (
               id, organisation_id, email, password_hash, full_name, role, timezone, is_active, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
            [
              userId,
              orgId,
              email,
              passwordHash,
              userSpec.fullName,
              userSpec.role,
              userSpec.timezone,
              now,
              now,
            ],
          );
          usersCreated++;
        }

        userIdByEmail.set(email, userId);
        if (userSpec.role === 'ADMIN' && !adminUserId) adminUserId = userId;
        if (userSpec.role === 'HANDLER' && !handlerUserId) handlerUserId = userId;
      }

      const policyByNumber = new Map<string, { id: string; spec: SeedPolicySpec }>();
      for (const policySpec of orgSpec.policies) {
        const [existingPolicies] = await pool.execute<IdRow[]>(
          `SELECT id FROM policies WHERE organisation_id = ? AND policy_number = ? LIMIT 1`,
          [orgId, policySpec.policyNumber],
        );

        let policyId = existingPolicies[0]?.id;
        if (!policyId) {
          policyId = generateUuidV7();
          await pool.execute(
            `INSERT INTO policies (
               id, organisation_id, policy_number, policyholder_name, policyholder_dob,
               cover_type, excess_amount, created_by_user_id, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              policyId,
              orgId,
              policySpec.policyNumber,
              policySpec.policyholderName,
              policySpec.policyholderDob,
              policySpec.coverType,
              policySpec.excessAmount,
              adminUserId,
              now,
              now,
            ],
          );
          policiesCreated++;
        }
        policyByNumber.set(policySpec.policyNumber, { id: policyId, spec: policySpec });
      }

      // Seed ordered approval rules idempotently by (organisation_id, name)
      const ruleIdByName = new Map<string, string>();
      for (const ruleSpec of SEED_RULES_BY_SLUG[orgSpec.slug] ?? []) {
        const [existingRules] = await pool.execute<IdRow[]>(
          `SELECT id FROM approval_rules WHERE organisation_id = ? AND name = ? LIMIT 1`,
          [orgId, ruleSpec.name],
        );

        let ruleId = existingRules[0]?.id;
        if (!ruleId) {
          ruleId = generateUuidV7();
          const approverUserIds = ruleSpec.approverUserEmails
            ? ruleSpec.approverUserEmails
                .map((e) => userIdByEmail.get(e.toLowerCase()))
                .filter((id): id is string => Boolean(id))
            : null;

          await pool.execute(
            `INSERT INTO approval_rules (
               id, organisation_id, name, priority_order, is_active, combinator,
               conditions_json, outcome_type, required_approvals, approver_group_type,
               approver_user_ids_json, priority_level, deny_reason, created_at, updated_at
             ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              ruleId,
              orgId,
              ruleSpec.name,
              ruleSpec.priorityOrder,
              ruleSpec.combinator,
              JSON.stringify(ruleSpec.conditions),
              ruleSpec.outcomeType,
              ruleSpec.requiredApprovals,
              ruleSpec.approverGroupType,
              approverUserIds ? JSON.stringify(approverUserIds) : null,
              ruleSpec.priorityLevel,
              ruleSpec.denyReason,
              now,
              now,
            ],
          );
          rulesCreated++;
        }
        ruleIdByName.set(ruleSpec.name, ruleId);
      }

      // Seed claims across all 7 states idempotently by (organisation_id, claim_reference)
      for (const claimSpec of buildDemoClaimsForSlug(orgSpec.slug, now)) {
        const [existingClaims] = await pool.execute<IdRow[]>(
          `SELECT id FROM claims WHERE organisation_id = ? AND claim_reference = ? LIMIT 1`,
          [orgId, claimSpec.claimReference],
        );
        if (existingClaims[0]) {
          continue;
        }

        const claimId = generateUuidV7();
        const sampleBuf = sampleBuffers[claimSpec.sampleFile];
        const s3Key = buildClaimPdfS3Key(orgId, claimId, claimSpec.sampleFile);
        await putObjectBuffer(s3Key, sampleBuf, 'application/pdf');

        const policyEntry = claimSpec.policyNumber
          ? policyByNumber.get(claimSpec.policyNumber) ?? null
          : null;

        const receivedAt = addDays(now, -claimSpec.daysAgoReceived);
        const ackDeadlineAt = calculateAcknowledgementDeadline(
          receivedAt,
          orgSpec.timezone,
          orgSpec.acknowledgementBusinessDays,
        );
        const acknowledgedAt =
          claimSpec.acknowledgedAfterDays !== undefined
            ? addDays(receivedAt, claimSpec.acknowledgedAfterDays)
            : null;
        const acknowledgedByUserId = claimSpec.acknowledgedByEmail
          ? userIdByEmail.get(claimSpec.acknowledgedByEmail.toLowerCase()) ?? null
          : null;
        const overdueNotifiedAt = claimSpec.markOverdueNotified
          ? new Date(ackDeadlineAt.getTime() + 3_600_000)
          : null;

        const matchedRuleId =
          claimSpec.matchedRuleName && ruleIdByName.has(claimSpec.matchedRuleName)
            ? ruleIdByName.get(claimSpec.matchedRuleName)!
            : null;

        const isApprovedOrPaid =
          claimSpec.status === 'APPROVED' ||
          claimSpec.status === 'PARTLY_PAID' ||
          claimSpec.status === 'SETTLED';

        const settlementAmount = claimSpec.settlementAmount ?? null;
        const excessSnapshot =
          isApprovedOrPaid && policyEntry ? policyEntry.spec.excessAmount : null;
        const amountPayable =
          isApprovedOrPaid && settlementAmount !== null && excessSnapshot !== null
            ? fromMinorUnits(
                calculateAmountPayable(toMinorUnits(settlementAmount), toMinorUnits(excessSnapshot)),
              )
            : null;

        let totalPaidMinor = 0;
        for (const p of claimSpec.payments ?? []) {
          totalPaidMinor += toMinorUnits(p.amount);
        }
        const totalPaid = fromMinorUnits(totalPaidMinor);

        const approvedAt =
          isApprovedOrPaid && claimSpec.approvedAfterDays !== undefined
            ? addDays(receivedAt, claimSpec.approvedAfterDays)
            : null;
        const settledAt =
          claimSpec.status === 'SETTLED' && claimSpec.settledAfterDays !== undefined
            ? addDays(receivedAt, claimSpec.settledAfterDays)
            : null;
        const deniedByUserId = claimSpec.deniedByEmail
          ? userIdByEmail.get(claimSpec.deniedByEmail.toLowerCase()) ?? null
          : null;

        const extractedFields = {
          policyNumber: {
            value: policyEntry?.spec.policyNumber ?? claimSpec.policyNumber,
            confidence: 0.95,
            source: 'LABELLED',
          },
          policyholderName: {
            value: policyEntry?.spec.policyholderName ?? null,
            confidence: 0.9,
            source: 'LABELLED',
          },
          dateOfIncident: {
            value: claimSpec.incidentDate,
            confidence: 0.95,
            source: 'LABELLED',
          },
          typeOfLoss: {
            value: claimSpec.typeOfLoss,
            confidence: 0.95,
            source: 'LABELLED',
          },
          amountClaimed: {
            value: claimSpec.amountClaimed,
            confidence: 0.95,
            source: 'LABELLED',
          },
          description: {
            value: claimSpec.description,
            confidence: 0.9,
            source: 'LABELLED',
          },
          warnings: [],
          meta: { pageCount: 1, extractorVersion: '1.0.0' },
        };

        const updatedAt = settledAt ?? approvedAt ?? acknowledgedAt ?? receivedAt;

        await pool.execute(
          `INSERT INTO claims (
             id, organisation_id, claim_reference, external_reference, policy_id,
             status, priority, received_at, acknowledgement_deadline_at,
             acknowledged_at, acknowledged_by_user_id, overdue_notified_at,
             source_pdf_s3_key, source_pdf_filename, source_pdf_size_bytes,
             extraction_status, extraction_error, extracted_text, extracted_fields_json,
             policy_number_value, policyholder_name_value, incident_date, type_of_loss,
             amount_claimed, description, matched_rule_id, matched_rule_name_snapshot,
             required_approvals_count, approver_group_type, assessment_cycle,
             settlement_amount, excess_snapshot, amount_payable, total_paid,
             approved_at, denied_reason, denied_by_user_id, settled_at,
             version, created_by_type, created_by_user_id, created_at, updated_at
           ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'COMPLETED', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'USER', ?, ?, ?)`,
          [
            claimId,
            orgId,
            claimSpec.claimReference,
            policyEntry?.id ?? null,
            claimSpec.status,
            claimSpec.priority,
            receivedAt,
            ackDeadlineAt,
            acknowledgedAt,
            acknowledgedByUserId,
            overdueNotifiedAt,
            s3Key,
            claimSpec.sampleFile,
            sampleBuf.byteLength,
            `Seeded demo claim from ${claimSpec.sampleFile}: ${claimSpec.description}`,
            JSON.stringify(extractedFields),
            policyEntry?.spec.policyNumber ?? claimSpec.policyNumber,
            policyEntry?.spec.policyholderName ?? null,
            claimSpec.incidentDate,
            claimSpec.typeOfLoss,
            claimSpec.amountClaimed,
            claimSpec.description,
            matchedRuleId,
            claimSpec.matchedRuleName ?? null,
            claimSpec.requiredApprovalsCount ?? 0,
            claimSpec.approverGroupType ?? null,
            claimSpec.assessmentCycle ?? 0,
            settlementAmount,
            excessSnapshot,
            amountPayable,
            totalPaid,
            approvedAt,
            claimSpec.deniedReason ?? null,
            deniedByUserId,
            settledAt,
            handlerUserId ?? adminUserId,
            receivedAt,
            updatedAt,
          ],
        );

        // Supporting NAMED_USERS assignments
        if (claimSpec.assignedApproverEmails && claimSpec.assignedApproverEmails.length > 0) {
          const cycle = claimSpec.assessmentCycle ?? 1;
          for (const email of claimSpec.assignedApproverEmails) {
            const uid = userIdByEmail.get(email.toLowerCase());
            if (!uid) continue;
            await pool.execute(
              `INSERT INTO claim_approver_assignments (
                 id, organisation_id, claim_id, assessment_cycle, user_id,
                 is_reassigned, assigned_by_user_id, created_at
               ) VALUES (?, ?, ?, ?, ?, 0, NULL, ?)`,
              [generateUuidV7(), orgId, claimId, cycle, uid, acknowledgedAt ?? receivedAt],
            );
          }
        }

        // Supporting claim_approvals & claim_decider_history
        if (claimSpec.approvedByEmails && settlementAmount !== null) {
          const cycle = claimSpec.assessmentCycle ?? 1;
          const decisionTime =
            claimSpec.approvedAfterDays !== undefined
              ? addDays(receivedAt, claimSpec.approvedAfterDays)
              : updatedAt;

          for (const email of claimSpec.approvedByEmails) {
            const approverId = userIdByEmail.get(email.toLowerCase());
            if (!approverId) continue;
            await pool.execute(
              `INSERT INTO claim_approvals (
                 id, organisation_id, claim_id, assessment_cycle, approver_user_id,
                 settlement_amount_snapshot, comment, created_at
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              [
                generateUuidV7(),
                orgId,
                claimId,
                cycle,
                approverId,
                settlementAmount,
                'Verified policy coverage and contractor estimate.',
                decisionTime,
              ],
            );
            await pool.execute(
              `INSERT INTO claim_decider_history (
                 claim_id, organisation_id, user_id, last_decision, decided_at
               ) VALUES (?, ?, ?, 'APPROVED', ?)
               ON DUPLICATE KEY UPDATE last_decision = VALUES(last_decision), decided_at = VALUES(decided_at)`,
              [claimId, orgId, approverId, decisionTime],
            );
          }
        }

        // Supporting info request comment & decider history
        if (claimSpec.infoRequestComment && claimSpec.infoRequestByEmail) {
          const authorId = userIdByEmail.get(claimSpec.infoRequestByEmail.toLowerCase());
          if (authorId) {
            const commentTime = addDays(receivedAt, 3);
            await pool.execute(
              `INSERT INTO claim_comments (
                 id, organisation_id, claim_id, author_user_id, comment_type, body, created_at
               ) VALUES (?, ?, ?, ?, 'INFO_REQUEST', ?, ?)`,
              [generateUuidV7(), orgId, claimId, authorId, claimSpec.infoRequestComment, commentTime],
            );
            await pool.execute(
              `INSERT INTO claim_decider_history (
                 claim_id, organisation_id, user_id, last_decision, decided_at
               ) VALUES (?, ?, ?, 'INFO_REQUESTED', ?)
               ON DUPLICATE KEY UPDATE last_decision = VALUES(last_decision), decided_at = VALUES(decided_at)`,
              [claimId, orgId, authorId, commentTime],
            );
          }
        }

        // Supporting denial decider history
        if (claimSpec.status === 'DENIED' && deniedByUserId) {
          const denyTime = addDays(receivedAt, 4);
          await pool.execute(
            `INSERT INTO claim_decider_history (
               claim_id, organisation_id, user_id, last_decision, decided_at
             ) VALUES (?, ?, ?, 'DENIED', ?)
             ON DUPLICATE KEY UPDATE last_decision = VALUES(last_decision), decided_at = VALUES(decided_at)`,
            [claimId, orgId, deniedByUserId, denyTime],
          );
        }

        // Supporting payments
        for (const pay of claimSpec.payments ?? []) {
          const payTime = addDays(receivedAt, pay.daysAfterReceived);
          const paymentId = generateUuidV7();
          await pool.execute(
            `INSERT INTO payments (
               id, organisation_id, claim_id, amount, payment_date, payment_reference,
               recorded_by_type, recorded_by_user_id, created_at
             ) VALUES (?, ?, ?, ?, ?, ?, 'USER', ?, ?)`,
            [
              paymentId,
              orgId,
              claimId,
              pay.amount,
              pay.paymentDate,
              pay.paymentReference,
              adminUserId,
              payTime,
            ],
          );
          await pool.execute(
            `INSERT INTO audit_logs (
               id, organisation_id, entity_type, entity_id, action,
               actor_type, actor_user_id, changes_json, created_at
             ) VALUES (?, ?, 'PAYMENT', ?, 'PAYMENT_RECORDED', 'USER', ?, ?, ?)`,
            [
              generateUuidV7(),
              orgId,
              paymentId,
              adminUserId,
              JSON.stringify({
                before: null,
                after: {
                  claimId,
                  amount: pay.amount,
                  paymentReference: pay.paymentReference,
                },
              }),
              payTime,
            ],
          );
        }

        // Baseline claim creation audit log
        await pool.execute(
          `INSERT INTO audit_logs (
             id, organisation_id, entity_type, entity_id, action,
             actor_type, actor_user_id, changes_json, created_at
           ) VALUES (?, ?, 'CLAIM', ?, 'CLAIM_CREATED', 'USER', ?, ?, ?)`,
          [
            generateUuidV7(),
            orgId,
            claimId,
            handlerUserId ?? adminUserId,
            JSON.stringify({
              before: null,
              after: {
                claimReference: claimSpec.claimReference,
                status: claimSpec.status,
                sourcePdfFilename: claimSpec.sampleFile,
              },
            }),
            receivedAt,
          ],
        );

        claimsCreated++;
      }
    }

    return { orgsCreated, usersCreated, policiesCreated, rulesCreated, claimsCreated };
  } finally {
    if (closeConnections) {
      await closeDbPool();
      closeS3Client();
    }
  }
}

const isDirectEntry =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  runStandardSeed({ closeConnections: true })
    .then((summary) => {
      console.log(
        `[seed] Complete. Created ${summary.orgsCreated} orgs, ${summary.usersCreated} users, ${summary.policiesCreated} policies, ${summary.rulesCreated} rules, ${summary.claimsCreated} claims (idempotent).`,
      );
    })
    .catch(async (err) => {
      console.error('[seed] Failed:', err);
      await closeDbPool();
      closeS3Client();
      process.exit(1);
    });
}
