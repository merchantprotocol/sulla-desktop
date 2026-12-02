-- SPDX-License-Identifier: GPL-2.0-or-later
-- A version id alone cannot distinguish publication, supersession and a restore
-- that reactivates the same version. Rotate this occurrence whenever a pointer
-- or its canonical scope is written, even when the resulting value is equal.
ALTER TABLE files
  ADD COLUMN IF NOT EXISTS publication_occurrence_id UUID NOT NULL DEFAULT gen_random_uuid();

CREATE OR REPLACE FUNCTION files_rotate_publication_occurrence() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  NEW.publication_occurrence_id := gen_random_uuid();
  RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS files_rotate_publication_occurrence_insert ON files;
CREATE TRIGGER files_rotate_publication_occurrence_insert
  BEFORE INSERT ON files FOR EACH ROW EXECUTE FUNCTION files_rotate_publication_occurrence();

DROP TRIGGER IF EXISTS files_rotate_publication_occurrence_update ON files;
CREATE TRIGGER files_rotate_publication_occurrence_update
  BEFORE UPDATE OF collection_id, path, deleted_at, published_version_id ON files
  FOR EACH ROW EXECUTE FUNCTION files_rotate_publication_occurrence();

ALTER TABLE files_publish_requests
  ADD COLUMN IF NOT EXISTS reviewed_collection_id UUID,
  ADD COLUMN IF NOT EXISTS reviewed_path TEXT,
  ADD COLUMN IF NOT EXISTS reviewed_published_version_id UUID,
  ADD COLUMN IF NOT EXISTS reviewed_occurrence_id UUID,
  ADD COLUMN IF NOT EXISTS receipt_capability TEXT CHECK(receipt_capability IS NULL OR receipt_capability='exact-v1');

CREATE TABLE IF NOT EXISTS files_publish_decision_receipts (
  decision_id TEXT PRIMARY KEY,
  request_id UUID NOT NULL REFERENCES files_publish_requests(id) ON DELETE CASCADE,
  collection_id UUID NOT NULL,
  file_id UUID NOT NULL,
  path TEXT NOT NULL,
  version_id UUID NOT NULL,
  reviewed_published_version_id UUID,
  reviewed_occurrence_id UUID NOT NULL,
  active_occurrence_id UUID NOT NULL,
  committed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(request_id, decision_id)
);
CREATE INDEX IF NOT EXISTS idx_files_publish_decision_receipts_active
  ON files_publish_decision_receipts(collection_id, file_id, path, version_id, active_occurrence_id);
