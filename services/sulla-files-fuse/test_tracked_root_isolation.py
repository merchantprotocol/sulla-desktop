# SPDX-License-Identifier: GPL-2.0-or-later
"""Tracked directory listings must never replace the home collection at ROOT_INODE."""
import asyncio
import unittest

from test_directory_paging import ReaddirToken, load_adapter


class DirectTrackedRootApi:
    async def entry(self, _collection_id, path):
        return {"path": path, "kind": "directory", "collectionId": "tracked", "collectionRoot": True}


class MisreportedDirectoryApi:
    async def directory_page(self, collection_id, path, cursor=None, etag=None):
        return {"rootCollectionId": "tracked", "entries": [{"path": "child.txt", "kind": "file", "size": 1}],
                "nextCursor": None}, '"misreported"'

    async def roots(self):
        return []


class TrackedRootApi:
    def __init__(self):
        self.directory_calls = []
        self.revision = 0

    async def directory_page(self, collection_id, path, cursor=None, etag=None):
        self.directory_calls.append((collection_id, path, cursor, etag))
        self.revision += 1
        effective_collection = collection_id or "home"
        if effective_collection == "home":
            entries = {
                "": [{"path": "Memory", "kind": "directory", "size": 0}],
                "Memory": [{"path": "sulla", "kind": "directory", "size": 0}],
                "Memory/sulla": [{"path": "goals.md", "kind": "file", "size": 12}],
            }.get(path, [])
        else:
            entries = {
                "": [{"path": "Memory", "kind": "directory", "size": 0}],
                "Memory": [{"path": "sulla", "kind": "directory", "size": 0}],
            }.get(path, [])
        return {"rootCollectionId": effective_collection, "entries": entries, "nextCursor": None}, f'"revision-{self.revision}"'

    async def roots(self):
        return [{"name": "SullaSyncFiles", "collectionId": "tracked"}]


class TrackedRootIsolationTests(unittest.TestCase):
    def setUp(self):
        self.adapter, self.pyfuse3 = load_adapter()

    def _list(self, operations, inode):
        token = ReaddirToken()
        asyncio.run(operations.readdir(inode, 0, token))
        return token.names

    # risk: namespace isolation — tracked listings must not replace the home collection queried at mount root.
    def test_tracked_root_and_nested_listing_keep_home_root_collection(self):
        api = TrackedRootApi()
        operations = self.adapter.SullaFiles(api)

        root_names = self._list(operations, self.pyfuse3.ROOT_INODE)
        self.assertIn(b"SullaSyncFiles", root_names)
        self.assertEqual(operations.nodes[self.pyfuse3.ROOT_INODE]["collectionId"], "home")
        tracked_root = operations.path_inode["SullaSyncFiles"]
        self.assertEqual(operations.nodes[tracked_root]["collectionId"], "tracked")

        self._list(operations, tracked_root)
        self.assertEqual(operations.nodes[self.pyfuse3.ROOT_INODE]["collectionId"], "home")
        tracked_memory = operations.path_inode["SullaSyncFiles/Memory"]
        self._list(operations, tracked_memory)
        tracked_sulla = operations.path_inode["SullaSyncFiles/Memory/sulla"]
        self.assertEqual(operations.nodes[tracked_sulla]["collectionId"], "tracked")
        self._list(operations, tracked_sulla)
        self.assertEqual(operations.nodes[self.pyfuse3.ROOT_INODE]["collectionId"], "home")

        previous_marker = operations.directory_etags[""]
        root_names = self._list(operations, self.pyfuse3.ROOT_INODE)
        self.assertIn(b"Memory", root_names)
        self.assertNotEqual(operations.directory_etags[""], previous_marker)
        self.assertEqual(api.directory_calls[-1][0:2], ("home", ""))
        self.assertEqual(operations.nodes[self.pyfuse3.ROOT_INODE]["collectionId"], "home")

        home_memory = operations.path_inode["Memory"]
        self.assertEqual(operations.nodes[home_memory]["collectionId"], "home")
        self._list(operations, home_memory)
        home_sulla = operations.path_inode["Memory/sulla"]
        self.assertEqual(operations.nodes[home_sulla]["collectionId"], "home")
        self._list(operations, home_sulla)
        goals = asyncio.run(operations.lookup(home_sulla, b"goals.md"))
        goals_inode = operations.path_inode["Memory/sulla/goals.md"]
        self.assertEqual(goals.st_ino, goals_inode)
        self.assertEqual(operations.nodes[goals_inode]["collectionId"], "home")
        self.assertEqual(api.directory_calls[-1][0:2], ("home", "Memory/sulla"))

    # risk: namespace isolation — a mismatched page root id cannot re-scope a populated directory or its children.
    def test_non_root_listing_keeps_its_collection_when_page_root_id_mismatches(self):
        operations = self.adapter.SullaFiles(MisreportedDirectoryApi())
        root = operations.nodes[self.pyfuse3.ROOT_INODE]
        root["collectionId"] = "home"
        memory = operations._node("Memory", True)
        operations.nodes[memory]["collectionId"] = "home"

        asyncio.run(operations._load_directory(memory, operations.nodes[memory]))

        child = operations.path_inode["Memory/child.txt"]
        self.assertEqual(root["collectionId"], "home")
        self.assertEqual(operations.nodes[memory]["collectionId"], "home")
        self.assertEqual(operations.nodes[child]["collectionId"], "home")

    # risk: namespace isolation — only the home root may learn its collection id from a root listing.
    def test_root_marked_as_collection_root_does_not_learn_collection_id(self):
        operations = self.adapter.SullaFiles(MisreportedDirectoryApi())
        root = operations.nodes[self.pyfuse3.ROOT_INODE]
        root["collectionRoot"] = True

        asyncio.run(operations._load_directory(self.pyfuse3.ROOT_INODE, root))

        self.assertIsNone(root.get("collectionId"))

    # risk: namespace isolation — direct LOOKUP of a virtual tracked root cannot claim ROOT_INODE's home collection.
    def test_direct_tracked_root_resolution_never_populates_root_from_tracked_child(self):
        for root_collection in ("home", None):
            with self.subTest(root_collection=root_collection):
                operations = self.adapter.SullaFiles(DirectTrackedRootApi())
                root = operations.nodes[self.pyfuse3.ROOT_INODE]
                root["collectionId"] = root_collection
                if root_collection == "home":
                    cached = operations._node("SullaSyncFiles", True)
                    operations.nodes[cached].update({"collectionId": "tracked", "collectionRoot": True})

                inode = asyncio.run(operations._resolve(self.pyfuse3.ROOT_INODE, b"SullaSyncFiles"))

                self.assertTrue(operations.nodes[inode].get("collectionRoot"))
                self.assertEqual(operations.nodes[inode]["collectionId"], "tracked")
                self.assertEqual(root["collectionId"], root_collection)


if __name__ == "__main__":
    unittest.main()
