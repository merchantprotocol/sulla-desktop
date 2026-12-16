// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Additive, inert storage for the eight singleton domain-memory writers.
 *
 * - multi_domain_observations: one logical observation per row (domain, scope, archive state, current head).
 * - multi_domain_observation_revisions: one sentence per row with its provenance and fact/inference level.
 *   Supersede appends a revision and moves the head; old revisions stay as history.
 *   The duplicate key (domain, scope, source_conversation_id, from_seq, to_seq, content_hash) makes a
 *   retried write of the same sentence from the same message range return the existing row.
 * - multi_domain_observation_evidence: extra corroborating provenance merged onto an observation.
 * - multi_domain_observation_bookmarks: per (domain, conversation) last reviewed conversation_messages.seq.
 *
 * Touches no v7 table and neither of the old identity_observations/observations tables.
 */
export const up = `
  CREATE TABLE IF NOT EXISTS multi_domain_observations (
    observation_id UUID PRIMARY KEY,
    domain TEXT NOT NULL CHECK (domain IN ('agent','business','environment','human','observation','projects','skills','world')),
    scope TEXT NOT NULL DEFAULT 'global' CHECK (scope = 'global'),
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','archived')),
    current_revision_id UUID,
    archived_at TIMESTAMPTZ,
    archived_by TEXT,
    archive_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (observation_id, domain, scope),
    CHECK ((status = 'active' AND archived_at IS NULL AND archive_reason IS NULL)
        OR (status = 'archived' AND archived_at IS NOT NULL AND archive_reason IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observations_domain_status
    ON multi_domain_observations (domain, scope, status, updated_at DESC);

  CREATE TABLE IF NOT EXISTS multi_domain_observation_revisions (
    revision_id UUID PRIMARY KEY,
    observation_id UUID NOT NULL,
    domain TEXT NOT NULL,
    scope TEXT NOT NULL,
    revision_number INTEGER NOT NULL CHECK (revision_number > 0),
    content TEXT NOT NULL CHECK (length(btrim(content)) > 0),
    content_hash TEXT NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    level TEXT NOT NULL CHECK (level IN ('fact','inference')),
    basis TEXT,
    source_thread_id TEXT NOT NULL,
    source_conversation_id TEXT NOT NULL,
    source_agent_id TEXT,
    source_channel_id TEXT,
    from_seq BIGINT NOT NULL CHECK (from_seq >= 0),
    to_seq BIGINT NOT NULL,
    evidence TEXT NOT NULL CHECK (length(btrim(evidence)) > 0),
    is_current BOOLEAN NOT NULL DEFAULT TRUE,
    supersedes_revision_id UUID REFERENCES multi_domain_observation_revisions(revision_id),
    superseded_by_revision_id UUID REFERENCES multi_domain_observation_revisions(revision_id),
    supersede_reason TEXT,
    written_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (observation_id, domain, scope) REFERENCES multi_domain_observations(observation_id, domain, scope),
    UNIQUE (observation_id, revision_number),
    CHECK (to_seq >= from_seq),
    CHECK ((revision_number = 1) = (supersedes_revision_id IS NULL)),
    CHECK (NOT is_current OR superseded_by_revision_id IS NULL)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS uq_multi_domain_observation_revisions_source_content
    ON multi_domain_observation_revisions (domain, scope, source_conversation_id, from_seq, to_seq, content_hash);
  CREATE UNIQUE INDEX IF NOT EXISTS uq_multi_domain_observation_revisions_one_current
    ON multi_domain_observation_revisions (observation_id) WHERE is_current;
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_revisions_current_domain
    ON multi_domain_observation_revisions (domain, scope, created_at DESC) WHERE is_current;
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_revisions_source
    ON multi_domain_observation_revisions (source_conversation_id, to_seq);

  CREATE TABLE IF NOT EXISTS multi_domain_observation_evidence (
    evidence_id UUID PRIMARY KEY,
    observation_id UUID NOT NULL REFERENCES multi_domain_observations(observation_id),
    revision_id UUID NOT NULL REFERENCES multi_domain_observation_revisions(revision_id),
    level TEXT NOT NULL CHECK (level IN ('fact','inference')),
    basis TEXT,
    source_thread_id TEXT NOT NULL,
    source_conversation_id TEXT NOT NULL,
    source_agent_id TEXT,
    source_channel_id TEXT,
    from_seq BIGINT NOT NULL CHECK (from_seq >= 0),
    to_seq BIGINT NOT NULL,
    evidence TEXT NOT NULL CHECK (length(btrim(evidence)) > 0),
    written_by TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (to_seq >= from_seq),
    UNIQUE (observation_id, source_conversation_id, from_seq, to_seq)
  );

  CREATE TABLE IF NOT EXISTS multi_domain_observation_bookmarks (
    domain TEXT NOT NULL CHECK (domain IN ('agent','business','environment','human','observation','projects','skills','world')),
    conversation_id TEXT NOT NULL,
    last_reviewed_seq BIGINT NOT NULL CHECK (last_reviewed_seq >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (domain, conversation_id)
  );

  COMMENT ON TABLE multi_domain_observation_revisions IS
    'Append-only sentence history. Supersede adds a revision and moves the head; archive is a soft status on the observation.';
  COMMENT ON COLUMN multi_domain_observation_revisions.content_hash IS
    'SHA-256 of NFKC, lower-cased, whitespace-collapsed content; part of the retry-safe duplicate key.';
  COMMENT ON TABLE multi_domain_observation_bookmarks IS
    'Per-domain writer bookmark: highest conversation_messages.seq reviewed for a conversation. Advance only after writes for that range commit.';
`;

/** Rollback is allowed only before any memory or bookmark has been written. */
export const down = `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM multi_domain_observations LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_revisions LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_evidence LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_bookmarks LIMIT 1) THEN
      RAISE EXCEPTION 'Refusing to drop multi-domain memory while memory or bookmark rows exist';
    END IF;
  END $$;

  DROP TABLE IF EXISTS multi_domain_observation_bookmarks;
  DROP TABLE IF EXISTS multi_domain_observation_evidence;
  DROP TABLE IF EXISTS multi_domain_observation_revisions;
  DROP TABLE IF EXISTS multi_domain_observations;
`;
