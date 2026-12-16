// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Durable per-domain aggregator inbox for the eight singleton memory writers.
 *
 * One row per (domain, thread_id). A finished turn upserts one row per domain;
 * repeat notifications coalesce (ON CONFLICT bumps last_notified_at,
 * notify_count and notify_generation). A writer claims every eligible row of
 * its domain as one batch (claimed_batch_id / claimed_generation). Ack deletes
 * only rows whose generation did not move while claimed; a row re-notified
 * during its claim is handed back to the queue instead of being lost.
 */
export const up = `
  CREATE TABLE IF NOT EXISTS memory_writer_inbox (
    domain             TEXT        NOT NULL,
    thread_id          TEXT        NOT NULL,
    first_notified_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_notified_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    notify_count       INTEGER     NOT NULL DEFAULT 1,
    notify_generation  BIGINT      NOT NULL DEFAULT 1,
    not_before         TIMESTAMPTZ NULL,
    claimed_batch_id   TEXT        NULL,
    claimed_by         TEXT        NULL,
    claimed_at         TIMESTAMPTZ NULL,
    claimed_generation BIGINT      NULL,
    attempts           INTEGER     NOT NULL DEFAULT 0,
    CONSTRAINT memory_writer_inbox_pkey PRIMARY KEY (domain, thread_id),
    CONSTRAINT memory_writer_inbox_domain_check CHECK (domain IN (
      'agent','business','environment','human','observation','projects','skills','world'
    )),
    CONSTRAINT memory_writer_inbox_claim_shape CHECK (
      (claimed_batch_id IS NULL AND claimed_at IS NULL AND claimed_generation IS NULL AND claimed_by IS NULL)
      OR (claimed_batch_id IS NOT NULL AND claimed_at IS NOT NULL AND claimed_generation IS NOT NULL AND claimed_by IS NOT NULL)
    )
  );

  CREATE INDEX IF NOT EXISTS memory_writer_inbox_pending_idx
    ON memory_writer_inbox (domain, last_notified_at)
    WHERE claimed_batch_id IS NULL;

  CREATE INDEX IF NOT EXISTS memory_writer_inbox_batch_idx
    ON memory_writer_inbox (claimed_batch_id)
    WHERE claimed_batch_id IS NOT NULL;
`;

export const down = `DROP TABLE IF EXISTS memory_writer_inbox;`;
