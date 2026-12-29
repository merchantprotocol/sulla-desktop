-- SPDX-License-Identifier: GPL-2.0-or-later
-- sulla-files:concurrent
-- File detail activity (FileDetailRepository.activity) reads one file's newest audit entries:
-- WHERE file_id=$1 ... ORDER BY at DESC LIMIT 100. audit_log had no file_id index, so each read
-- scanned and sorted the whole table (22-27 s on large installs). Built CONCURRENTLY so writers
-- are not blocked on large tables; the migrator runs it outside a transaction and drops an
-- INVALID index left by an interrupted build before retrying. Partial: rows without a file
-- (account-level events) can never match file_id=$1.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_audit_log_file_at ON audit_log(file_id, at DESC) WHERE file_id IS NOT NULL;
