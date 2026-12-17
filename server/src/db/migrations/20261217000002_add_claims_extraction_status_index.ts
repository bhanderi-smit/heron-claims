import type { Knex } from 'knex';

/**
 * DEF-3: Additive composite index on claims(organisation_id, extraction_status, updated_at DESC, id DESC)
 * so Admin GET /api/v1/claims/extraction-failures and its covering COUNT(*) stay O(log N) at 200k+ rows.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE claims
    ADD KEY idx_claims_org_extraction_updated (organisation_id, extraction_status, updated_at DESC, id DESC);
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`
    ALTER TABLE claims
    DROP KEY idx_claims_org_extraction_updated;
  `);
}
