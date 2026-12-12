// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Additive, inert storage for verified, asynchronously-written observations. */
export const up = `
  CREATE TABLE IF NOT EXISTS multi_domain_observation_clock (
    singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
    epoch TEXT NOT NULL DEFAULT gen_random_uuid()::text,
    cursor BIGINT NOT NULL DEFAULT 0 CHECK (cursor >= 0)
  );
  INSERT INTO multi_domain_observation_clock (singleton) VALUES (TRUE) ON CONFLICT (singleton) DO NOTHING;

  CREATE TABLE IF NOT EXISTS multi_domain_observation_scope_grants (
    authority_ref TEXT PRIMARY KEY,
    subject_id TEXT,
    agent_id TEXT,
    workspace_id TEXT,
    auth_epoch TEXT,
    grant_fence BIGINT NOT NULL DEFAULT 1 CHECK (grant_fence > 0),
    revoked_at TIMESTAMPTZ,
    revocation_id TEXT UNIQUE,
    revocation_actor_id TEXT,
    revocation_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
      (revoked_at IS NULL AND subject_id IS NOT NULL AND agent_id IS NOT NULL AND workspace_id IS NOT NULL AND auth_epoch IS NOT NULL
        AND revocation_id IS NULL AND revocation_actor_id IS NULL AND revocation_reason IS NULL)
      OR
      (revoked_at IS NOT NULL AND revocation_id IS NOT NULL AND revocation_actor_id IS NOT NULL AND revocation_reason IS NOT NULL)
    )
  );
  COMMENT ON TABLE multi_domain_observation_scope_grants IS
    'Opaque one-use grant references. Scope identity is immutable; revocation advances the fence and leaves a tombstone.';

  CREATE TABLE IF NOT EXISTS multi_domain_observation_sources (
    source_id TEXT PRIMARY KEY,
    source_kind TEXT NOT NULL CHECK (source_kind = 'conversation_user_turn'),
    thread_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    actor_label TEXT NOT NULL,
    committed_at TIMESTAMPTZ NOT NULL,
    manifest_hash TEXT NOT NULL,
    scope_manifest JSONB NOT NULL,
    evidence_manifest JSONB NOT NULL,
    persisted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (thread_id, turn_id)
  );

  CREATE TABLE IF NOT EXISTS multi_domain_observation_jobs (
    job_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source_id TEXT NOT NULL REFERENCES multi_domain_observation_sources(source_id),
    ingest_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','leased','retry','completed','no-op','quarantined')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    lease_owner TEXT,
    lease_token UUID,
    lease_until TIMESTAMPTZ,
    fence BIGINT NOT NULL DEFAULT 0 CHECK (fence >= 0),
    checkpoint JSONB NOT NULL DEFAULT '{"phase":"pending","nextIndex":0}'::jsonb,
    last_error_code TEXT,
    applied_count INTEGER NOT NULL DEFAULT 0 CHECK (applied_count >= 0),
    ignored_count INTEGER NOT NULL DEFAULT 0 CHECK (ignored_count >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_id, ingest_key),
    CHECK ((status = 'leased') = (lease_token IS NOT NULL AND lease_owner IS NOT NULL AND lease_until IS NOT NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_jobs_claim
    ON multi_domain_observation_jobs (next_attempt_at, created_at)
    WHERE status IN ('queued','retry','leased');

  CREATE TABLE IF NOT EXISTS multi_domain_observation_claims (
    claim_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    claim_identity TEXT NOT NULL,
    domain TEXT NOT NULL CHECK (domain IN ('agent','business','environment','human','observation','projects','skills','world')),
    claim_subject TEXT NOT NULL,
    claim_predicate TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL DEFAULT '',
    auth_epoch TEXT NOT NULL,
    authority_ref TEXT NOT NULL REFERENCES multi_domain_observation_scope_grants(authority_ref),
    grant_fence BIGINT NOT NULL CHECK (grant_fence > 0),
    head_revision_id UUID,
    head_cursor BIGINT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (authority_ref, grant_fence, domain, claim_identity)
  );
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_claim_scope
    ON multi_domain_observation_claims (authority_ref, grant_fence, domain, head_cursor);

  CREATE TABLE IF NOT EXISTS multi_domain_observation_revisions (
    revision_id UUID PRIMARY KEY,
    claim_id UUID NOT NULL REFERENCES multi_domain_observation_claims(claim_id),
    operation TEXT NOT NULL CHECK (operation IN ('upsert','remove')),
    domain TEXT NOT NULL CHECK (domain IN ('agent','business','environment','human','observation','projects','skills','world')),
    statement TEXT,
    priority BOOLEAN NOT NULL DEFAULT FALSE,
    occurred_at TIMESTAMPTZ NOT NULL,
    actor_id TEXT NOT NULL,
    actor_label TEXT NOT NULL,
    scope_context TEXT NOT NULL,
    context TEXT NOT NULL,
    disposition TEXT NOT NULL CHECK (disposition IN ('support','correction','retirement')),
    provenance TEXT NOT NULL,
    source_id TEXT NOT NULL REFERENCES multi_domain_observation_sources(source_id),
    expected_head_revision_id UUID,
    change_cursor BIGINT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK ((operation = 'upsert' AND statement IS NOT NULL AND disposition IN ('support','correction'))
        OR (operation = 'remove' AND statement IS NULL AND disposition = 'retirement'))
  );
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_revisions_claim_cursor
    ON multi_domain_observation_revisions (claim_id, change_cursor DESC);

  CREATE TABLE IF NOT EXISTS multi_domain_observation_evidence (
    source_id TEXT NOT NULL REFERENCES multi_domain_observation_sources(source_id),
    evidence_id TEXT NOT NULL,
    evidence_reference TEXT NOT NULL,
    content_sha256 TEXT NOT NULL,
    origin_role TEXT NOT NULL CHECK (origin_role = 'user'),
    verified BOOLEAN NOT NULL CHECK (verified),
    PRIMARY KEY (source_id, evidence_id)
  );

  CREATE TABLE IF NOT EXISTS multi_domain_observation_claim_evidence (
    claim_id UUID NOT NULL REFERENCES multi_domain_observation_claims(claim_id),
    source_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    first_revision_id UUID NOT NULL REFERENCES multi_domain_observation_revisions(revision_id),
    PRIMARY KEY (claim_id, source_id, evidence_id),
    FOREIGN KEY (source_id, evidence_id) REFERENCES multi_domain_observation_evidence(source_id, evidence_id)
  );

  CREATE TABLE IF NOT EXISTS multi_domain_observation_revision_evidence (
    revision_id UUID NOT NULL REFERENCES multi_domain_observation_revisions(revision_id),
    source_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL,
    PRIMARY KEY (revision_id, source_id, evidence_id),
    FOREIGN KEY (source_id, evidence_id) REFERENCES multi_domain_observation_evidence(source_id, evidence_id)
  );
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_revision_evidence_source
    ON multi_domain_observation_revision_evidence (source_id, revision_id);

  CREATE TABLE IF NOT EXISTS multi_domain_observation_changes (
    cursor BIGINT PRIMARY KEY,
    claim_id UUID NOT NULL REFERENCES multi_domain_observation_claims(claim_id),
    revision_id UUID NOT NULL REFERENCES multi_domain_observation_revisions(revision_id),
    operation TEXT NOT NULL CHECK (operation IN ('upsert','remove')),
    subject_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL DEFAULT '',
    auth_epoch TEXT NOT NULL,
    authority_ref TEXT NOT NULL REFERENCES multi_domain_observation_scope_grants(authority_ref),
    grant_fence BIGINT NOT NULL CHECK (grant_fence > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS idx_multi_domain_observation_changes_scope_cursor
    ON multi_domain_observation_changes (authority_ref, grant_fence, cursor);

  CREATE TABLE IF NOT EXISTS multi_domain_observation_source_revocations (
    source_id TEXT PRIMARY KEY,
    revocation_id TEXT NOT NULL UNIQUE,
    actor_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    occurred_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );

  COMMENT ON COLUMN multi_domain_observation_jobs.checkpoint IS
    'Durable untrusted extraction plan plus next candidate offset; never exposed as recall data.';
  COMMENT ON TABLE multi_domain_observation_revisions IS
    'Append-only history. Retirements are tombstone revisions; current visibility is determined by the claim head.';
  COMMENT ON TABLE multi_domain_observation_changes IS
    'Append-only, commit-ordered change feed. Scope-filtered consumers may observe cursor gaps.';
`;

/** Preserve any durable source/history; rollback is allowed only before the writer has data. */
export const down = `
  DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM multi_domain_observation_sources LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_jobs LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_claims LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_revisions LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_changes LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_source_revocations LIMIT 1)
      OR EXISTS (SELECT 1 FROM multi_domain_observation_scope_grants LIMIT 1) THEN
      RAISE EXCEPTION 'Refusing to drop multi-domain observations while durable source or history rows exist';
    END IF;
  END $$;

  DROP TABLE IF EXISTS multi_domain_observation_source_revocations;
  DROP TABLE IF EXISTS multi_domain_observation_changes;
  DROP TABLE IF EXISTS multi_domain_observation_revision_evidence;
  DROP TABLE IF EXISTS multi_domain_observation_claim_evidence;
  DROP TABLE IF EXISTS multi_domain_observation_evidence;
  DROP TABLE IF EXISTS multi_domain_observation_revisions;
  DROP TABLE IF EXISTS multi_domain_observation_claims;
  DROP TABLE IF EXISTS multi_domain_observation_jobs;
  DROP TABLE IF EXISTS multi_domain_observation_sources;
  DROP TABLE IF EXISTS multi_domain_observation_scope_grants;
  DROP TABLE IF EXISTS multi_domain_observation_clock;
`;
