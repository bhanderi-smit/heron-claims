import type { RowDataPacket } from 'mysql2/promise';
import { hashPassword } from '../api/auth/password.js';
import type { CoverType, UserRole } from '../domain/enums.js';
import { generateUuidV7 } from '../domain/uuid.js';
import { closeDbPool, getDbPool } from '../infra/db.js';

interface IdRow extends RowDataPacket {
  id: string;
}

interface SeedOrg {
  name: string;
  slug: string;
  timezone: string;
  currency: string;
  acknowledgementBusinessDays: number;
  users: Array<{
    email: string;
    fullName: string;
    role: UserRole;
    timezone: string;
  }>;
  policies: Array<{
    policyNumber: string;
    policyholderName: string;
    policyholderDob: string;
    coverType: CoverType;
    excessAmount: string;
  }>;
}

const DEMO_PASSWORD = process.env.SEED_DEMO_PASSWORD || 'HeronDemo123!';

const SEED_ORGS: SeedOrg[] = [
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
    ],
  },
];

async function run(): Promise<void> {
  const pool = getDbPool();
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  const now = new Date();

  let orgsCreated = 0;
  let usersCreated = 0;
  let policiesCreated = 0;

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

    let adminUserId: string | null = null;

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

      if (userSpec.role === 'ADMIN') {
        adminUserId = userId;
      }
    }

    for (const policySpec of orgSpec.policies) {
      const [existingPolicies] = await pool.execute<IdRow[]>(
        `SELECT id FROM policies WHERE organisation_id = ? AND policy_number = ? LIMIT 1`,
        [orgId, policySpec.policyNumber],
      );

      if (!existingPolicies[0]) {
        const policyId = generateUuidV7();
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
    }
  }

  console.log(
    `[seed] Complete. Created ${orgsCreated} orgs, ${usersCreated} users, ${policiesCreated} policies (idempotent).`,
  );
  await closeDbPool();
}

run().catch(async (err) => {
  console.error('[seed] Failed:', err);
  await closeDbPool();
  process.exit(1);
});
