import errno
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import uuid

import archive


class FailedSnapshotTest(unittest.TestCase):
    def test_only_remove_our_unpublished_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            home = Path(tmp)
            source, thread, child = [str(uuid.uuid4()) for _ in range(3)]
            (home/'sessions').mkdir()
            raw = home/'sessions'/(thread+'.jsonl')
            header = json.dumps(dict(type='session_meta', payload=dict(id=thread)))
            raw.write_text(header)
            with sqlite3.connect(home/'hapi.db') as db:
                db.execute('create table sessions(id, namespace, metadata)')
                db.execute('insert into sessions values(?,?,?)',
                           (source, 'lab', json.dumps(dict(codexSessionId=thread))))
            db.close()
            base = home/'deepseek-archives'
            partial = base/(child+'.partial')

            def fail(folder, *_):
                (folder/'rollout.jsonl').write_text('incomplete')
                raise OSError(errno.ENOSPC, 'disk full')

            args = (home, home, source, thread, child, 'lab')
            with patch.object(archive, '_populate', side_effect=fail), patch.object(archive.os, 'umask'):
                with self.assertRaises(OSError) as caught:
                    archive.snapshot(*args)
                self.assertEqual(caught.exception.errno, errno.ENOSPC)
                self.assertFalse(partial.exists())
                self.assertFalse((base/child).exists())
                self.assertEqual(raw.read_text(), header)
                partial.mkdir()
                (partial/'sentinel').write_text('other worker')
                with self.assertRaises(FileExistsError):
                    archive.snapshot(*args)
                self.assertEqual((partial/'sentinel').read_text(), 'other worker')
