// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Makes transcript provenance optional on multi_domain_observation_revisions while keeping it all-or-none.
 *
 * - Drops NOT NULL on the five core provenance columns (source_thread_id, source_conversation_id,
 *   from_seq, to_seq, evidence). Existing rows are untouched.
 * - Replaces the evidence CHECK so NULL is allowed while blank non-NULL evidence stays rejected.
 * - Adds chk_multi_domain_observation_revisions_provenance_all_or_none: either all five core
 *   provenance columns plus source_agent_id/source_channel_id are NULL, or all five core columns
 *   are NOT NULL.
 * - Adds partial unique index uq_multi_domain_observation_revisions_manual_current_content on
 *   (domain, scope, content_hash) WHERE source_conversation_id IS NULL AND is_current so
 *   provenance-less writes deduplicate per domain+sentence while superseded revisions remain
 *   historical and do not block reverting or re-adding a sentence.
 * - Leaves multi_domain_observation_evidence untouched (merge_domain_memory_evidence still requires
 *   full transcript provenance).
 */
export const up = `
  ALTER TABLE multi_domain_observation_revisions
    ALTER COLUMN source_thread_id DROP NOT NULL,
    ALTER COLUMN source_conversation_id DROP NOT NULL,
    ALTER COLUMN from_seq DROP NOT NULL,
    ALTER COLUMN to_seq DROP NOT NULL,
    ALTER COLUMN evidence DROP NOT NULL;

  ALTER TABLE multi_domain_observation_revisions
    DROP CONSTRAINT IF EXISTS multi_domain_observation_revisions_evidence_check,
    DROP CONSTRAINT IF EXISTS chk_multi_domain_observation_revisions_evidence_nonblank,
    DROP CONSTRAINT IF EXISTS chk_multi_domain_observation_revisions_provenance_all_or_none;

  ALTER TABLE multi_domain_observation_revisions
    ADD CONSTRAINT chk_multi_domain_observation_revisions_evidence_nonblank
      CHECK (evidence IS NULL OR length(btrim(evidence)) > 0),
    ADD CONSTRAINT chk_multi_domain_observation_revisions_provenance_all_or_none
      CHECK (
        (
          source_thread_id IS NULL
          AND source_conversation_id IS NULL
          AND from_seq IS NULL
          AND to_seq IS NULL
          AND evidence IS NULL
          AND source_agent_id IS NULL
          AND source_channel_id IS NULL
        )
        OR (
          source_thread_id IS NOT NULL
          AND source_conversation_id IS NOT NULL
          AND from_seq IS NOT NULL
          AND to_seq IS NOT NULL
          AND evidence IS NOT NULL
        )
      );

  CREATE UNIQUE INDEX IF NOT EXISTS uq_multi_domain_observation_revisions_manual_current_content
    ON multi_domain_observation_revisions (domain, scope, content_hash)
    WHERE source_conversation_id IS NULL AND is_current;

  COMMENT ON INDEX uq_multi_domain_observation_revisions_manual_current_content IS
    'Deduplicates current provenance-less revisions by (domain, scope, content_hash); superseded revisions are excluded so a sentence can be reverted or re-added after superseding.';
`;

/** Rollback is allowed only when no provenance-less revision rows exist. */
export const down = `
  DO $$
  BEGIN
    IF EXISTS (
      SELECT 1 FROM multi_domain_observation_revisions
       WHERE source_conversation_id IS NULL
          OR source_thread_id IS NULL
          OR from_seq IS NULL
          OR to_seq IS NULL
          OR evidence IS NULL
       LIMIT 1
    ) THEN
      RAISE EXCEPTION 'Refusing to restore NOT NULL provenance on multi_domain_observation_revisions while provenance-less rows exist';
    END IF;
  END $$;

  DROP INDEX IF EXISTS uq_multi_domain_observation_revisions_manual_current_content;

  ALTER TABLE multi_domain_observation_revisions
    DROP CONSTRAINT IF EXISTS chk_multi_domain_observation_revisions_provenance_all_or_none,
    DROP CONSTRAINT IF EXISTS chk_multi_domain_observation_revisions_evidence_nonblank,
    DROP CONSTRAINT IF EXISTS multi_domain_observation_revisions_evidence_check;

  ALTER TABLE multi_domain_observation_revisions
    ALTER COLUMN source_thread_id SET NOT NULL,
    ALTER COLUMN source_conversation_id SET NOT NULL,
    ALTER COLUMN from_seq SET NOT NULL,
    ALTER COLUMN to_seq SET NOT NULL,
    ALTER COLUMN evidence SET NOT NULL,
    ADD CONSTRAINT multi_domain_observation_revisions_evidence_check CHECK (length(btrim(evidence)) > 0);
`;
