# SPDX-License-Identifier: GPL-2.0-or-later
"""A mount write whose base went stale is saved on the current head, never dropped."""
import errno
import os
import tempfile
import unittest

from test_directory_paging import load_adapter


def files_error(status, message):
    error = OSError(errno.EAGAIN if status == 409 else errno.EIO, message)
    error.status = status
    error.detail = {"error": message}
    return error


class WriteRebaseTests(unittest.TestCase):
    def setUp(self):
        self.adapter, _ = load_adapter()
        self.api = self.adapter.FilesApi("http://files", "/unused")
        self.sent = []
        self.replies = []
        self.api._send = self.send
        self.spool = tempfile.TemporaryFile()
        self.spool.write(b"the whole file")
        self.spool.flush()

    def tearDown(self):
        self.spool.close()

    def send(self, path, method, body, headers, **_kwargs):
        self.sent.append((path, dict(headers)))
        reply = self.replies.pop(0)
        if isinstance(reply, Exception):
            raise reply
        return 200, {}, b'{"versionId": "v-new", "sourceHash": "h"}'

    def write(self, version_id="v-old", source_hash="h-old"):
        return self.api._write_sync("file-1", self.spool, os.fstat(self.spool.fileno()).st_size, version_id, source_hash)

    # Story: A plain mount write after Files changed underneath still saves, through one client retry without If-Match, so the writer's bytes are not lost.
    # Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat, "agent edits reaching Files is VITAL" (PR #4048)
    # Catches: the client surfacing EAGAIN to the app (lost save) instead of resending once on the current head.
    def test_a_stale_base_is_resent_once_without_if_match_and_saves(self):
        self.replies = [files_error(409, "Files mount version changed"), None]
        result, merged = self.write()
        self.assertEqual(result["versionId"], "v-new")
        self.assertEqual(len(self.sent), 2)
        self.assertIn("If-Match", self.sent[0][1])
        self.assertNotIn("If-Match", self.sent[1][1])
        self.assertNotIn("X-Sulla-Source-Hash", self.sent[1][1])

    # Story: Only a "version changed" conflict is retried; a write with no base sends no If-Match and any other failure is reported, not retried.
    # Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
    # Catches: the retry swallowing real failures, or a base-less write inventing an If-Match.
    def test_other_failures_are_not_retried_and_a_baseless_write_sends_no_if_match(self):
        self.replies = [files_error(403, "forbidden")]
        with self.assertRaises(OSError):
            self.write()
        self.assertEqual(len(self.sent), 1)
        self.sent.clear()
        self.replies = [None]
        self.write(version_id=None, source_hash=None)
        self.assertEqual(len(self.sent), 1)
        self.assertNotIn("If-Match", self.sent[0][1])

    # Story: Two stale conflicts in a row are reported once, not retried forever.
    # Asked: 2026-12-16 2:14 PM · Source: Sulla Desktop chat (PR #4048)
    # Catches: an unbounded resend loop when Files keeps answering 409.
    def test_a_second_conflict_is_reported_after_one_retry(self):
        self.replies = [files_error(409, "Files mount version changed"), files_error(409, "Files mount version changed")]
        with self.assertRaises(OSError):
            self.write()
        self.assertEqual(len(self.sent), 2)


if __name__ == "__main__":
    unittest.main()
