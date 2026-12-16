import type { Knex } from 'knex';

const UUID_COL = 'CHAR(36) CHARACTER SET ascii COLLATE ascii_general_ci';
const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function up(knex: Knex): Promise<void> {
  // 1. organisations
  await knex.raw(`
    CREATE TABLE organisations (
      id ${UUID_COL} NOT NULL,
      name VARCHAR(150) NOT NULL,
      slug VARCHAR(100) NOT NULL,
      timezone VARCHAR(64) NOT NULL DEFAULT 'Europe/London',
      currency CHAR(3) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL DEFAULT 'GBP',
      acknowledgement_business_days TINYINT UNSIGNED NOT NULL DEFAULT 5,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_organisations_slug (slug)
    ) ${TABLE_OPTS};
  `);

  // 2. users
  await knex.raw(`
    CREATE TABLE users (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      email VARCHAR(255) NOT NULL,
      password_hash VARCHAR(255) NOT NULL,
      full_name VARCHAR(150) NOT NULL,
      role ENUM('HANDLER','ADJUSTER','ADMIN') NOT NULL,
      timezone VARCHAR(64) NOT NULL DEFAULT 'Europe/London',
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_users_email (email),
      KEY idx_users_org_role_active (organisation_id, role, is_active),
      CONSTRAINT fk_users_org FOREIGN KEY (organisation_id) REFERENCES organisations(id)
    ) ${TABLE_OPTS};
  `);

  // 3. policies
  await knex.raw(`
    CREATE TABLE policies (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      policy_number VARCHAR(64) NOT NULL,
      policyholder_name VARCHAR(200) NOT NULL,
      policyholder_dob DATE NOT NULL,
      cover_type ENUM('HOME','CONTENTS','LANDLORD') NOT NULL,
      excess_amount DECIMAL(12,2) NOT NULL DEFAULT 0.00,
      created_by_user_id ${UUID_COL} NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY idx_policies_org_num (organisation_id, policy_number),
      KEY idx_policies_org_name (organisation_id, policyholder_name),
      CONSTRAINT fk_policies_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_policies_created_by FOREIGN KEY (created_by_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 4. approval_rules
  await knex.raw(`
    CREATE TABLE approval_rules (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      name VARCHAR(150) NOT NULL,
      priority_order INT UNSIGNED NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      combinator ENUM('AND','OR') NOT NULL DEFAULT 'AND',
      conditions_json JSON NOT NULL,
      outcome_type ENUM('REQUIRE_APPROVAL','AUTO_DENY') NOT NULL,
      required_approvals TINYINT UNSIGNED NULL,
      approver_group_type ENUM('ALL_ADJUSTERS','ALL_ADMINS','NAMED_USERS') NULL,
      approver_user_ids_json JSON NULL,
      priority_level ENUM('LOW','NORMAL','HIGH','URGENT') NULL,
      deny_reason TEXT NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_rules_org_active_order (organisation_id, is_active, priority_order),
      CONSTRAINT fk_rules_org FOREIGN KEY (organisation_id) REFERENCES organisations(id)
    ) ${TABLE_OPTS};
  `);

  // 5. api_keys (created before claims so claims.created_by_api_key_id FK resolves)
  await knex.raw(`
    CREATE TABLE api_keys (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      name VARCHAR(120) NOT NULL,
      key_prefix VARCHAR(16) NOT NULL,
      key_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_general_ci NOT NULL,
      access_level ENUM('READ_ONLY','READ_WRITE') NOT NULL,
      rate_limit_per_min INT UNSIGNED NOT NULL DEFAULT 120,
      last_used_at DATETIME(3) NULL,
      revoked_at DATETIME(3) NULL,
      created_by_user_id ${UUID_COL} NOT NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uq_api_keys_hash (key_hash),
      KEY idx_api_keys_org_created (organisation_id, created_at DESC),
      CONSTRAINT fk_api_keys_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_api_keys_created_by FOREIGN KEY (created_by_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 6. claims (core 200k+ table with 13 tuned composite indexes)
  await knex.raw(`
    CREATE TABLE claims (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      claim_reference VARCHAR(32) NOT NULL,
      external_reference VARCHAR(128) NULL,
      policy_id ${UUID_COL} NULL,
      status ENUM('REPORTED','IN_ASSESSMENT','INFORMATION_REQUESTED','DENIED','APPROVED','PARTLY_PAID','SETTLED') NOT NULL DEFAULT 'REPORTED',
      priority ENUM('LOW','NORMAL','HIGH','URGENT') NULL,
      received_at DATETIME(3) NOT NULL,
      acknowledgement_deadline_at DATETIME(3) NOT NULL,
      acknowledged_at DATETIME(3) NULL,
      acknowledged_by_user_id ${UUID_COL} NULL,
      overdue_notified_at DATETIME(3) NULL,
      source_pdf_s3_key VARCHAR(512) NOT NULL,
      source_pdf_filename VARCHAR(255) NOT NULL,
      source_pdf_size_bytes INT UNSIGNED NOT NULL,
      extraction_status ENUM('PENDING','PROCESSING','COMPLETED','FAILED') NOT NULL DEFAULT 'PENDING',
      extraction_error TEXT NULL,
      extracted_text MEDIUMTEXT NULL,
      extracted_fields_json JSON NULL,
      policy_number_value VARCHAR(64) NULL,
      policyholder_name_value VARCHAR(200) NULL,
      incident_date DATE NULL,
      type_of_loss ENUM('WATER_DAMAGE','FIRE','THEFT','STORM','ACCIDENTAL_DAMAGE','OTHER') NULL,
      amount_claimed DECIMAL(12,2) NULL,
      description TEXT NULL,
      matched_rule_id ${UUID_COL} NULL,
      matched_rule_name_snapshot VARCHAR(150) NULL,
      required_approvals_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
      approver_group_type ENUM('ALL_ADJUSTERS','ALL_ADMINS','NAMED_USERS') NULL,
      assessment_cycle INT UNSIGNED NOT NULL DEFAULT 0,
      settlement_amount DECIMAL(12,2) NULL,
      excess_snapshot DECIMAL(12,2) NULL,
      amount_payable DECIMAL(12,2) NULL,
      total_paid DECIMAL(12,2) NOT NULL DEFAULT 0.00,
      approved_at DATETIME(3) NULL,
      denied_reason TEXT NULL,
      denied_by_user_id ${UUID_COL} NULL,
      settled_at DATETIME(3) NULL,
      version INT UNSIGNED NOT NULL DEFAULT 1,
      created_by_type ENUM('USER','API_KEY') NOT NULL,
      created_by_user_id ${UUID_COL} NULL,
      created_by_api_key_id ${UUID_COL} NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY idx_claims_org_ref (organisation_id, claim_reference),
      UNIQUE KEY idx_claims_org_extref (organisation_id, external_reference),
      KEY idx_claims_org_received_id (organisation_id, received_at DESC, id DESC),
      KEY idx_claims_org_status_received (organisation_id, status, received_at DESC, id DESC),
      KEY idx_claims_org_loss_received (organisation_id, type_of_loss, received_at DESC, id DESC),
      KEY idx_claims_org_policy_received (organisation_id, policy_id, received_at DESC),
      KEY idx_claims_org_updated_id (organisation_id, updated_at ASC, id ASC),
      KEY idx_claims_org_amount (organisation_id, amount_claimed DESC, id DESC),
      KEY idx_claims_org_deadline (organisation_id, status, acknowledgement_deadline_at, overdue_notified_at),
      KEY idx_claims_org_ack_deadline (organisation_id, acknowledgement_deadline_at, id),
      KEY idx_claims_org_report_ack (organisation_id, received_at, acknowledged_at, acknowledgement_deadline_at),
      KEY idx_claims_org_report_approved (organisation_id, approved_at, status, amount_payable, total_paid),
      KEY idx_claims_org_report_settle (organisation_id, status, settled_at, received_at),
      CONSTRAINT fk_claims_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_claims_policy FOREIGN KEY (policy_id) REFERENCES policies(id),
      CONSTRAINT fk_claims_ack_user FOREIGN KEY (acknowledged_by_user_id) REFERENCES users(id),
      CONSTRAINT fk_claims_rule FOREIGN KEY (matched_rule_id) REFERENCES approval_rules(id) ON DELETE SET NULL,
      CONSTRAINT fk_claims_denied_by FOREIGN KEY (denied_by_user_id) REFERENCES users(id),
      CONSTRAINT fk_claims_created_user FOREIGN KEY (created_by_user_id) REFERENCES users(id),
      CONSTRAINT fk_claims_created_api_key FOREIGN KEY (created_by_api_key_id) REFERENCES api_keys(id)
    ) ${TABLE_OPTS};
  `);

  // 7. claim_approver_assignments
  await knex.raw(`
    CREATE TABLE claim_approver_assignments (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      claim_id ${UUID_COL} NOT NULL,
      assessment_cycle INT UNSIGNED NOT NULL,
      user_id ${UUID_COL} NOT NULL,
      is_reassigned BOOLEAN NOT NULL DEFAULT FALSE,
      assigned_by_user_id ${UUID_COL} NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY idx_caa_claim_cycle_user (claim_id, assessment_cycle, user_id),
      KEY idx_caa_org_user_cycle (organisation_id, user_id, assessment_cycle),
      CONSTRAINT fk_caa_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_caa_claim FOREIGN KEY (claim_id) REFERENCES claims(id),
      CONSTRAINT fk_caa_user FOREIGN KEY (user_id) REFERENCES users(id),
      CONSTRAINT fk_caa_assigned_by FOREIGN KEY (assigned_by_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 8. claim_approvals (with active_flag VIRTUAL generated column & unique active constraint)
  await knex.raw(`
    CREATE TABLE claim_approvals (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      claim_id ${UUID_COL} NOT NULL,
      assessment_cycle INT UNSIGNED NOT NULL,
      approver_user_id ${UUID_COL} NOT NULL,
      settlement_amount_snapshot DECIMAL(12,2) NOT NULL,
      comment TEXT NULL,
      invalidated_at DATETIME(3) NULL,
      invalidation_reason VARCHAR(100) NULL,
      active_flag TINYINT GENERATED ALWAYS AS (IF(invalidated_at IS NULL, 1, NULL)) VIRTUAL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY idx_claim_approvals_active (claim_id, assessment_cycle, approver_user_id, active_flag),
      KEY idx_ca_cycle_valid (claim_id, assessment_cycle, invalidated_at, approver_user_id),
      KEY idx_ca_org_approver (organisation_id, approver_user_id),
      CONSTRAINT fk_ca_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_ca_claim FOREIGN KEY (claim_id) REFERENCES claims(id),
      CONSTRAINT fk_ca_approver FOREIGN KEY (approver_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 9. claim_decider_history
  await knex.raw(`
    CREATE TABLE claim_decider_history (
      claim_id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      user_id ${UUID_COL} NOT NULL,
      last_decision ENUM('APPROVED','DENIED','INFO_REQUESTED') NOT NULL,
      decided_at DATETIME(3) NOT NULL,
      PRIMARY KEY (claim_id, user_id),
      KEY idx_cdh_org_user_decided (organisation_id, user_id, decided_at DESC),
      CONSTRAINT fk_cdh_claim FOREIGN KEY (claim_id) REFERENCES claims(id),
      CONSTRAINT fk_cdh_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_cdh_user FOREIGN KEY (user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 10. claim_comments
  await knex.raw(`
    CREATE TABLE claim_comments (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      claim_id ${UUID_COL} NOT NULL,
      author_user_id ${UUID_COL} NOT NULL,
      comment_type ENUM('INFO_REQUEST','INFO_RESPONSE','NOTE') NOT NULL,
      body TEXT NOT NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_comments_claim_created (claim_id, created_at ASC),
      CONSTRAINT fk_comments_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_comments_claim FOREIGN KEY (claim_id) REFERENCES claims(id),
      CONSTRAINT fk_comments_author FOREIGN KEY (author_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 11. payments
  await knex.raw(`
    CREATE TABLE payments (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      claim_id ${UUID_COL} NOT NULL,
      amount DECIMAL(12,2) NOT NULL,
      payment_date DATE NOT NULL,
      payment_reference VARCHAR(120) NOT NULL,
      recorded_by_type ENUM('USER','API_KEY') NOT NULL,
      recorded_by_user_id ${UUID_COL} NULL,
      recorded_by_api_key_id ${UUID_COL} NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_payments_org_claim_created (organisation_id, claim_id, created_at ASC),
      KEY idx_payments_org_date (organisation_id, payment_date),
      CONSTRAINT fk_payments_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_payments_claim FOREIGN KEY (claim_id) REFERENCES claims(id),
      CONSTRAINT fk_payments_user FOREIGN KEY (recorded_by_user_id) REFERENCES users(id),
      CONSTRAINT fk_payments_api_key FOREIGN KEY (recorded_by_api_key_id) REFERENCES api_keys(id)
    ) ${TABLE_OPTS};
  `);

  // 12. webhooks
  await knex.raw(`
    CREATE TABLE webhooks (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      url VARCHAR(2048) NOT NULL,
      secret VARCHAR(128) NOT NULL,
      events_json JSON NOT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by_user_id ${UUID_COL} NOT NULL,
      created_at DATETIME(3) NOT NULL,
      updated_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_webhooks_org_active (organisation_id, is_active),
      CONSTRAINT fk_webhooks_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_webhooks_created_by FOREIGN KEY (created_by_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);

  // 13. webhook_deliveries
  await knex.raw(`
    CREATE TABLE webhook_deliveries (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      webhook_id ${UUID_COL} NOT NULL,
      event_type VARCHAR(64) NOT NULL,
      payload_json JSON NOT NULL,
      attempt_count INT UNSIGNED NOT NULL DEFAULT 0,
      status ENUM('PENDING','DELIVERED','FAILED') NOT NULL DEFAULT 'PENDING',
      last_http_status INT UNSIGNED NULL,
      last_error TEXT NULL,
      next_retry_at DATETIME(3) NULL,
      delivered_at DATETIME(3) NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_wd_webhook_created (webhook_id, created_at DESC),
      CONSTRAINT fk_wd_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_wd_webhook FOREIGN KEY (webhook_id) REFERENCES webhooks(id)
    ) ${TABLE_OPTS};
  `);

  // 14. audit_logs
  await knex.raw(`
    CREATE TABLE audit_logs (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      entity_type ENUM('CLAIM','POLICY','APPROVAL_RULE','API_KEY','PAYMENT','WEBHOOK','ORGANISATION') NOT NULL,
      entity_id ${UUID_COL} NOT NULL,
      action VARCHAR(64) NOT NULL,
      actor_type ENUM('USER','API_KEY','SYSTEM') NOT NULL,
      actor_user_id ${UUID_COL} NULL,
      actor_api_key_id ${UUID_COL} NULL,
      changes_json JSON NOT NULL,
      created_at DATETIME(3) NOT NULL,
      PRIMARY KEY (id),
      KEY idx_audit_org_entity (organisation_id, entity_type, entity_id, created_at DESC),
      KEY idx_audit_org_created (organisation_id, created_at DESC),
      CONSTRAINT fk_audit_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_audit_user FOREIGN KEY (actor_user_id) REFERENCES users(id),
      CONSTRAINT fk_audit_api_key FOREIGN KEY (actor_api_key_id) REFERENCES api_keys(id)
    ) ${TABLE_OPTS};
  `);

  // 15. export_jobs
  await knex.raw(`
    CREATE TABLE export_jobs (
      id ${UUID_COL} NOT NULL,
      organisation_id ${UUID_COL} NOT NULL,
      requested_by_user_id ${UUID_COL} NOT NULL,
      filters_json JSON NOT NULL,
      status ENUM('QUEUED','PROCESSING','READY','FAILED') NOT NULL DEFAULT 'QUEUED',
      row_count INT UNSIGNED NULL,
      s3_key VARCHAR(512) NULL,
      error_message TEXT NULL,
      created_at DATETIME(3) NOT NULL,
      completed_at DATETIME(3) NULL,
      PRIMARY KEY (id),
      KEY idx_exports_org_user_created (organisation_id, requested_by_user_id, created_at DESC),
      CONSTRAINT fk_exports_org FOREIGN KEY (organisation_id) REFERENCES organisations(id),
      CONSTRAINT fk_exports_user FOREIGN KEY (requested_by_user_id) REFERENCES users(id)
    ) ${TABLE_OPTS};
  `);
}

export async function down(knex: Knex): Promise<void> {
  const dropOrder = [
    'export_jobs',
    'audit_logs',
    'webhook_deliveries',
    'webhooks',
    'payments',
    'claim_comments',
    'claim_decider_history',
    'claim_approvals',
    'claim_approver_assignments',
    'claims',
    'api_keys',
    'approval_rules',
    'policies',
    'users',
    'organisations',
  ];

  for (const table of dropOrder) {
    await knex.schema.dropTableIfExists(table);
  }
}
