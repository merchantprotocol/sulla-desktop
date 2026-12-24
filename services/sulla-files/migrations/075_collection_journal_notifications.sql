-- SPDX-License-Identifier: GPL-2.0-or-later
-- Wake parked collection-journal readers after committed writes, including purge tombstones.
CREATE OR REPLACE FUNCTION notify_collection_journal_change() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_notify('sulla_collection_journal_changed', NEW.collection_id::text);
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS journal_collection_change_notify ON journal;
CREATE TRIGGER journal_collection_change_notify
  AFTER INSERT ON journal
  FOR EACH ROW EXECUTE FUNCTION notify_collection_journal_change();

DROP TRIGGER IF EXISTS purge_tombstone_collection_change_notify ON file_purge_tombstones;
CREATE TRIGGER purge_tombstone_collection_change_notify
  AFTER INSERT ON file_purge_tombstones
  FOR EACH ROW EXECUTE FUNCTION notify_collection_journal_change();
