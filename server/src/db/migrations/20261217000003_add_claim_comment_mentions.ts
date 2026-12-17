import type { Knex } from 'knex';

const UUID_COL = 'CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci';
const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

/**
 * DEF-5: Normalized join table for @mentions on claim comments with FK integrity
 * and indexed user mention lookup.
 */
export async function up(knex: Knex): Promise<void> {
  await knex.raw(`
    CREATE TABLE claim_comment_mentions (
      comment_id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      claim_id ${UUID_COL} NOT NULL,
      mentioned_user_id ${UUID_COL} NOT NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (comment_id, mentioned_user_id),
      KEY idx_ccm_org_user_created (organisation_id, mentioned_user_id, created_at DESC),
      KEY idx_ccm_claim (claim_id),
      CONSTRAINT fk_ccm_comment FOREIGN KEY (comment_id) REFERENCES claim_comments(id) ON DELETE CASCADE,
      CONSTRAINT fk_ccm_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_ccm_claim FOREIGN KEY (claim_id) REFERENCES claims(id),
      CONSTRAINT fk_ccm_user FOREIGN KEY (mentioned_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);
}

export async function down(knex: Knex): Promise<void> {
  await knex.raw(`DROP TABLE IF EXISTS claim_comment_mentions;`);
}
