// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Keep a durable before-image whenever a published Files package replaces a legacy/local row. */
export const up = `
  CREATE TABLE IF NOT EXISTS agent_definition_projection_backups (
    agent_definition_id       TEXT NOT NULL,
    projected_file_id         UUID NOT NULL,
    projected_version_id      UUID NOT NULL,
    before_image              JSONB NOT NULL CHECK (jsonb_typeof(before_image) = 'object'),
    captured_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    projected_updated_at      TIMESTAMPTZ,
    restored_at               TIMESTAMPTZ,
    PRIMARY KEY (agent_definition_id, projected_file_id, projected_version_id)
  );
`;

// Before-images must survive an application rollback so the prior row can still be restored.
// The runtime also fences a restored exact publication via restored_at; a new Files version is
// required before that projection can be retried.
export const down = 'SELECT 1;';
