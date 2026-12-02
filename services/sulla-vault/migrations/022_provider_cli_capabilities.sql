-- SPDX-License-Identifier: GPL-2.0-or-later
-- Provider CLI leases bind an opaque capability hash to a precise local vault grant.
-- Raw capability values and provider credentials are never stored in this table.
CREATE TABLE IF NOT EXISTS provider_cli_leases (
  lease_id uuid PRIMARY KEY,
  token_hash text NOT NULL UNIQUE CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  subject_id text NOT NULL,
  agent_id text NOT NULL,
  job_id text NOT NULL,
  container_id text NOT NULL,
  provider text NOT NULL CHECK (provider IN ('anthropic', 'openai')),
  integration_id text NOT NULL,
  account_id text NOT NULL,
  auth_mode text NOT NULL CHECK (auth_mode IN ('api_key', 'chatgpt_oauth')),
  operations text[] NOT NULL CHECK (cardinality(operations) > 0),
  vault_generation bigint NOT NULL CHECK (vault_generation >= 0),
  issued_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  renewed_at timestamptz,
  CHECK (expires_at > issued_at)
);

CREATE INDEX IF NOT EXISTS provider_cli_leases_active_expiry_idx
  ON provider_cli_leases (expires_at)
  WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS provider_cli_leases_job_idx
  ON provider_cli_leases (subject_id, agent_id, job_id)
  WHERE revoked_at IS NULL;
