# SPDX-License-Identifier: GPL-2.0-or-later
"""Recordings on the shell mount: lazy ranged reads, bounded block cache, stale/missing mapping, read-only tracked roots."""
import asyncio
import errno
import os
import types
import unittest

from test_directory_paging import FUSEError, ReaddirToken
from test_large_file_range_reads import MIB, SIZE, FakeFiles, FakeResponse, LargeFileReadTests, synthetic

BLOCK = 4 * MIB


class RecordingsMountReadTests(unittest.TestCase):
    mounted = LargeFileReadTests.mounted

    # Story: Jonathon asked (2026-12-29 8:05 PM, chat with the Product Owner) to remove the 64 MiB cap so agents can open recordings.
    # Catches: a read-only open() that downloads/hydrates the whole file before the first read.
    def test_read_only_open_does_not_hydrate_the_file(self):
        _, operations, inode, fake = self.mounted()
        info = asyncio.run(operations.open(inode, os.O_RDONLY, None))
        self.assertEqual(fake.content_requests, [])
        self.assertTrue(operations.handles[info.fh]["remoteRead"])
        self.assertIsNone(operations.handles[info.fh]["file"])

    # Story: same. Catches: range reads returning shifted/short bytes, or the 4 MiB block alignment fetching the wrong span.
    def test_range_read_returns_exact_bytes_and_requests_one_aligned_block(self):
        _, operations, inode, fake = self.mounted()

        async def scenario():
            info = await operations.open(inode, os.O_RDONLY, None)
            return await operations.read(info.fh, 70 * MIB + 17, 1000)

        self.assertEqual(asyncio.run(scenario()), synthetic(70 * MIB + 17, 70 * MIB + 1017))
        self.assertEqual(fake.content_requests, [f"bytes={68 * MIB}-{72 * MIB - 1}"])

    # Story: same. Catches: block cache growing with file size (OOM on a 2 GiB recording) or no reuse for sequential 128 KiB kernel reads.
    def test_sequential_128k_reads_reuse_blocks_and_cache_stays_bounded(self):
        adapter, operations, inode, fake = self.mounted()

        async def scenario():
            info = await operations.open(inode, os.O_RDONLY, None)
            offset, widest = 0, 0
            while offset < SIZE:
                chunk = await operations.read(info.fh, offset, 128 * 1024)
                self.assertEqual(chunk, synthetic(offset, offset + len(chunk)))
                offset += len(chunk)
                widest = max(widest, len(operations.remote_blocks))
            return widest

        widest = asyncio.run(scenario())
        blocks_in_file = -(-SIZE // BLOCK)
        self.assertGreater(blocks_in_file, adapter.REMOTE_READ_CACHE_BLOCKS)
        self.assertLessEqual(widest, adapter.REMOTE_READ_CACHE_BLOCKS)
        self.assertEqual(len(fake.content_requests), blocks_in_file)  # one fetch per block, not one per 128 KiB read

    # Story: same. Catches: stale content served after the file changed (412 must surface as ESTALE, not data or EIO).
    def test_version_conflict_maps_to_estale_and_missing_to_enoent(self):
        _, operations, inode, fake = self.mounted()
        for status, expected in ((412, errno.ESTALE), (404, errno.ENOENT)):
            fake_status = status

            def request(method, url, body=None, headers=None, _status=fake_status, _inner=fake.request, **kw):
                if url.endswith("/content"):
                    return FakeResponse(_status, {"Content-Length": "2"}, b"{}")
                return _inner(method, url, body, headers, **kw)

            operations.api.http.request = request
            operations.remote_blocks.clear()

            async def scenario():
                info = await operations.open(inode, os.O_RDONLY, None)
                return await operations.read(info.fh, 0, 4096)

            with self.assertRaises(FUSEError) as caught:
                asyncio.run(scenario())
            self.assertEqual(caught.exception.errno, expected, f"HTTP {status}")

    # Story: same. Catches: a different version's ETag being accepted mid-read (torn read across versions).
    def test_etag_of_another_version_is_rejected_as_estale(self):
        _, operations, inode, fake = self.mounted()
        inner = fake.request

        def request(method, url, body=None, headers=None, **kw):
            response = inner(method, url, body, headers, **kw)
            if url.endswith("/content"): response.headers["ETag"] = '"v2"'
            return response

        operations.api.http.request = request

        async def scenario():
            info = await operations.open(inode, os.O_RDONLY, None)
            return await operations.read(info.fh, 0, 4096)

        with self.assertRaises(FUSEError) as caught:
            asyncio.run(scenario())
        self.assertEqual(caught.exception.errno, errno.ESTALE)

    # Story: same. Every ranged request pins the version the file was opened at.
    def test_ranged_requests_send_if_match_for_the_opened_version(self):
        _, operations, inode, fake = self.mounted()
        seen = []
        inner = fake.request

        def request(method, url, body=None, headers=None, **kw):
            if url.endswith("/content"): seen.append(headers)
            return inner(method, url, body, headers, **kw)

        operations.api.http.request = request
        asyncio.run(self._read_first(operations, inode))
        self.assertTrue(seen and all(h.get("If-Match") == '"v1"' and h["Range"].startswith("bytes=") for h in seen))

    @staticmethod
    async def _read_first(operations, inode):
        info = await operations.open(inode, os.O_RDONLY, None)
        return await operations.read(info.fh, 0, 10)


class TrackedRootApi:
    def __init__(self):
        self.created = []

    async def directory_page(self, collection_id, path, cursor=None, etag=None):
        if collection_id == "home":
            return {"rootCollectionId": "home", "entries": [{"path": "notes.txt", "kind": "file", "size": 1}], "nextCursor": None}, '"h"'
        return {"rootCollectionId": collection_id, "entries": [{"path": "2026-12-29 Demo 🎬", "kind": "directory", "size": 0}], "nextCursor": None}, '"r"'

    async def roots(self):
        return [{"name": "Recordings", "collectionId": "rec"}]

    async def create(self, collection_id, path):
        self.created.append((collection_id, path))
        return {"id": "x"}


class RecordingsTrackedRootTests(unittest.TestCase):
    def setUp(self):
        from test_directory_paging import load_adapter
        self.adapter, self.pyfuse3 = load_adapter()
        self.operations = self.adapter.SullaFiles(TrackedRootApi())
        self.operations.nodes[self.pyfuse3.ROOT_INODE]["collectionId"] = "home"

    # Story: Recordings is a tracked folder that shows at /mnt/sulla-files/Recordings/ (asked 2026-12-29 8:05 PM).
    # Catches: tracked roots missing from the mount top level, or session folders not listed beneath it.
    def test_recordings_listed_at_mount_top_level_with_its_sessions(self):
        token = ReaddirToken()
        asyncio.run(self.operations.readdir(self.pyfuse3.ROOT_INODE, 0, token))
        self.assertIn(b"Recordings", token.names)
        self.assertIn(b"notes.txt", token.names)
        inode = self.operations.path_inode["Recordings"]
        self.assertTrue(self.operations.nodes[inode]["readOnlyCollection"])
        sessions = ReaddirToken()
        asyncio.run(self.operations.readdir(inode, 0, sessions))
        self.assertIn("2026-12-29 Demo 🎬".encode(), sessions.names)

    # Story: same. Catches: the mount accepting writes into a tracked (host-owned) folder instead of EROFS.
    def test_writes_into_recordings_are_rejected_with_erofs(self):
        token = ReaddirToken()
        asyncio.run(self.operations.readdir(self.pyfuse3.ROOT_INODE, 0, token))
        inode = self.operations.path_inode["Recordings"]
        for call in (lambda: self.operations.create(inode, b"x.mp4", 0o644, os.O_RDWR, None),
                     lambda: self.operations.mkdir(inode, b"new", 0o755, None)):
            with self.assertRaises(FUSEError) as caught:
                asyncio.run(call())
            self.assertEqual(caught.exception.errno, errno.EROFS)
        self.assertEqual(self.operations.api.created, [])


if __name__ == "__main__":
    unittest.main()
