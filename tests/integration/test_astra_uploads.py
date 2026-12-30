"""Worker storage invariants without FFmpeg or a Unix socket."""
import asyncio
import io
from pathlib import Path
import struct
import sys
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / 'deploy/systemd'))
import astra_worker as worker

OWNER = dict(keyId='a', principalId='p', workspaceId='w', revision=1, mime='video/mp4')
HEADER = b'\x00\x00\x00\x18ftypisom'


class StorageTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.store = worker.Uploads()
        self.addCleanup(self.store.close)

    def put(self):
        item = worker.Upload(OWNER, io.BytesIO(HEADER), len(HEADER))
        self.store.files[item.metadata['id']] = item
        return item

    def test_expiry_is_absolute_and_invalidates_borrowed_source(self):
        with patch.object(worker.time, 'time', return_value=1000) as clock:
            item = self.put()
            file_id = item.metadata['id']
            item.busy = True
            clock.return_value = 1899
            self.assertIs(self.store.lookup(OWNER, file_id), item)
            clock.return_value = 1900
            with self.assertRaises(worker.Failure) as error:
                item.check(OWNER)
            self.assertEqual(error.exception.status, 404)
            self.store.prune(1)
            self.assertTrue(item.source.closed)
            self.assertFalse(self.store.files)

    def test_unreadable_policy_blocks_access_but_preserves_unexpired_files(self):
        item = self.put()
        with patch.object(worker, 'load_policy', side_effect=OSError):
            with self.assertRaises(worker.Failure) as error:
                worker.authorize_binding(OWNER)
            self.assertEqual(error.exception.status, 503)
        self.store.prune(None)
        self.assertFalse(item.source.closed)
        item.deadline = 0
        self.store.prune(None)
        self.assertTrue(item.source.closed)

    def test_revision_change_closes_source(self):
        item = self.put()
        self.store.prune(2)
        self.assertTrue(item.source.closed)
        self.assertFalse(self.store.files)

    async def test_pending_reservations_count_toward_global_limit(self):
        self.put()
        self.store.pending.update(('x', 'y', 'z'))
        with self.assertRaises(worker.Failure) as error:
            await self.store.upload(OWNER, None, None)
        self.assertEqual(error.exception.status, 429)

    async def test_incomplete_frame_releases_source_and_slot(self):
        reader = asyncio.StreamReader()
        reader.feed_data(struct.pack('>I', len(HEADER)) + HEADER)
        reader.feed_eof()
        source = io.BytesIO()
        with patch.object(worker.tempfile, 'TemporaryFile', return_value=source), patch.object(worker, 'send'):
            with self.assertRaises(asyncio.IncompleteReadError):
                await self.store.upload(OWNER, reader, None)
        self.assertTrue(source.closed)
        self.assertFalse(self.store.pending)
        self.assertFalse(self.store.files)

    async def test_encryption_tag_crossing_block_boundary(self):
        source = io.BytesIO(HEADER.ljust(65534, b'\0') + b'encv')
        with self.assertRaises(worker.Failure) as error:
            await worker.probe(source, OWNER)
        self.assertEqual(error.exception.status, 415)


if __name__ == '__main__':
    unittest.main()
