# SPDX-License-Identifier: GPL-2.0-or-later
"""Files over 64 MiB open and read through the mount without downloading the whole file."""
import asyncio
import hashlib
import json
import re
import tempfile
import types
import unittest

from test_directory_paging import load_adapter

MIB = 1024 * 1024
SIZE = 96 * MIB + 12345  # past the old 64 MiB cap, not block aligned
BOUNDARY = 64 * MIB


BLOCK = 65536


def _block(index):
    return hashlib.sha256(str(index).encode()).digest() * (BLOCK // 32)


def synthetic(start, end):
    """Bytes [start, end) of the synthetic recording; each 64 KiB block is distinct so offsets are checkable."""
    out = bytearray()
    for index in range(start // BLOCK, (end - 1) // BLOCK + 1 if end > start else start // BLOCK):
        block = _block(index)
        lo, hi = max(start, index * BLOCK) - index * BLOCK, min(end, (index + 1) * BLOCK) - index * BLOCK
        out += block[lo:hi]
    return bytes(out)


class FakeResponse:
    def __init__(self, status, headers, body):
        self.status, self.headers, self._body = status, headers, body

    def stream(self, amount, decode_content=False):
        for offset in range(0, len(self._body), amount):
            yield self._body[offset:offset + amount]

    def read(self, *_args):
        return self._body

    def release_conn(self):
        pass


class FakeFiles:
    """Files service stand-in: /v1/fuse/entry plus /v1/fuse/files/<id>/content honoring Range."""
    def __init__(self):
        self.content_bytes_served = 0
        self.content_requests = []

    def request(self, method, url, body=None, headers=None, **_kwargs):
        headers = headers or {}
        if url.endswith("/v1/fuse/write-capabilities"):
            payload = b'{"strictContentCas": 1}'
            return FakeResponse(200, {"Content-Length": str(len(payload))}, payload)
        if "/v1/fuse/entry" in url:
            payload = json.dumps({"id": "big", "path": "big.mp4", "size": SIZE, "versionId": "v1", "kind": "file"}).encode()
            return FakeResponse(200, {"Content-Length": str(len(payload))}, payload)
        if re.search(r"/v1/fuse/files/big/content$", url):
            wanted = next((v for k, v in headers.items() if k.lower() == "range"), None)
            self.content_requests.append(wanted)
            etag = {"ETag": '"v1"', "X-Sulla-Source-Hash": "h"}
            if wanted:
                start, _, end = re.fullmatch(r"bytes=(\d*)-(\d*)", wanted).groups()
                first, last = int(start), min(int(end) if end else SIZE - 1, SIZE - 1)
                data = synthetic(first, last + 1)
                self.content_bytes_served += len(data)
                return FakeResponse(206, {**etag, "Content-Length": str(len(data)), "Content-Range": f"bytes {first}-{last}/{SIZE}"}, data)
            # No Range header: a whole-file download. Do not materialise 96 MiB; stream lazily.
            self.content_bytes_served += SIZE
            return FakeResponse(200, {**etag, "Content-Length": str(SIZE)}, synthetic(0, SIZE))
        raise AssertionError(f"unexpected request {method} {url}")


class LargeFileReadTests(unittest.TestCase):
    def mounted(self):
        adapter, pyfuse3 = load_adapter()
        pyfuse3.FileInfo = lambda fh: types.SimpleNamespace(fh=fh)
        spool = tempfile.TemporaryDirectory()
        self.addCleanup(spool.cleanup)
        adapter.SPOOL_DIR = spool.name
        api = adapter.FilesApi("http://files", "/unused")
        api._token = lambda: "synthetic"
        fake = FakeFiles()
        api.http.request = fake.request
        operations = adapter.SullaFiles(api)
        inode = operations._node("big.mp4", False)
        operations.nodes[inode].update({"id": "big", "size": SIZE, "versionId": "v1", "collectionId": "home", "filesPath": "big.mp4"})
        return adapter, operations, inode, fake

    # Story: Jonathon can open a recording larger than 64 MiB from the mount so that agents can edit it (no 64 MiB cap).
    # Asked: 2026-12-29 8:05 PM · Source: chat with the Product Owner, epic "Recordings agents can open and edit"
    # Catches: open() refusing a >64 MiB file (EFBIG) or reading bytes past 64 MiB wrong.
    def test_file_over_64_mib_opens_and_reads_correct_bytes_across_the_old_cap(self):
        _, operations, inode, _ = self.mounted()

        async def scenario():
            info = await operations.open(inode, 0, None)
            head = await operations.read(info.fh, 0, 4096)
            across = await operations.read(info.fh, BOUNDARY - 2048, 4096)
            tail = await operations.read(info.fh, SIZE - 100, 4096)
            return head, across, tail

        head, across, tail = asyncio.run(scenario())
        self.assertEqual(head, synthetic(0, 4096))
        self.assertEqual(across, synthetic(BOUNDARY - 2048, BOUNDARY + 2048))
        self.assertEqual(tail, synthetic(SIZE - 100, SIZE))  # short read at EOF, not an error

    # Story: same. Opening a 96 MiB recording to read a few seconds of it must not download all of it.
    # Catches: whole-file download at open() (memory/disk/time grows with file size).
    def test_reading_a_small_range_of_a_large_file_does_not_download_the_whole_file(self):
        _, operations, inode, fake = self.mounted()

        async def scenario():
            info = await operations.open(inode, 0, None)
            return await operations.read(info.fh, 70 * MIB, 65536)

        data = asyncio.run(scenario())
        self.assertEqual(data, synthetic(70 * MIB, 70 * MIB + 65536))
        self.assertLess(fake.content_bytes_served, 64 * MIB)

    # Story: same. The whole file can be read end to end.
    # Catches: truncated or corrupted reads of a large file (hash mismatch).
    def test_sequential_read_of_whole_large_file_matches_the_source(self):
        _, operations, inode, _ = self.mounted()

        async def scenario():
            info = await operations.open(inode, 0, None)
            digest, offset = hashlib.sha256(), 0
            while True:
                chunk = await operations.read(info.fh, offset, 4 * MIB)
                if not chunk: break
                digest.update(chunk); offset += len(chunk)
            return digest.hexdigest(), offset

        digest, total = asyncio.run(scenario())
        expected = hashlib.sha256()
        for start in range(0, SIZE, 8 * MIB): expected.update(synthetic(start, min(SIZE, start + 8 * MIB)))
        self.assertEqual(total, SIZE)
        self.assertEqual(digest, expected.hexdigest())

    # Story: same. Writes past 64 MiB succeed (e.g. a screen recording appended to by an editor).
    # Catches: write() answering EFBIG once the file passes 64 MiB.
    def test_write_past_64_mib_is_accepted(self):
        import os
        _, operations, inode, _ = self.mounted()

        async def scenario():
            info = await operations.open(inode, os.O_WRONLY | os.O_TRUNC, None)
            return await operations.write(info.fh, 70 * MIB, b"x" * 4096)

        self.assertEqual(asyncio.run(scenario()), 4096)


if __name__ == "__main__":
    unittest.main()
