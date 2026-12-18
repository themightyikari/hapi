import json
from pathlib import Path
import unittest
from tempfile import TemporaryDirectory
from uuid import uuid4
from unittest.mock import patch, Mock
from contextlib import nullcontext

from bridge import Bridge, BridgeError, MODEL
from reply_limits import capacity, TIMEOUTS, WAIT_SECONDS, read_limit, thread_key


class LimitTests(unittest.TestCase):
    def test_timeout_and_thread_isolation(self):
        with TemporaryDirectory() as d:
            root = Path(d)
            (root/'replies').mkdir()
            a, b = str(uuid4()), str(uuid4())
            self.assertIsNone(thread_key(dict(client_metadata=dict(thread_id=a), prompt_cache_key=b)))
            self.assertEqual(thread_key(dict(client_metadata=dict(thread_id=a), prompt_cache_key=a)), a)
            for limit, seconds in [(8192, 900), (16384, 1200), (32768, 1800), (65536, 3600), (131072, 7200)]:
                (root/'replies'/(a+'.json')).write_text(json.dumps(dict(tokens=limit)))
                self.assertEqual(TIMEOUTS[read_limit(root, a)], seconds)
                self.assertEqual(read_limit(root,b), 32768)

    def test_only_sustained_quiet_with_spare_capacity_can_bypass_an_idle_connection(self):
        live = dict(waiting=0, connections=1, decode_tokens_per_second=0, prefill_tokens_per_second=0)
        health = dict(warming=False, live=live, max_batch_size=3)
        self.assertEqual(capacity(health, None, 0), (False, 0))
        self.assertEqual(capacity(health, 0, 11), (False, 0))
        self.assertEqual(capacity(health, 0, 12), (True, 0))
        for key in ('waiting', 'decode_tokens_per_second', 'prefill_tokens_per_second', 'connections'):
            self.assertEqual(capacity(dict(health, live=dict(live, **{key: 3})), 0, 50), (False, None))
        self.assertEqual(capacity(dict(health, warming=True), 0, 50), (False, None))

    @patch('bridge.time.sleep')
    def test_waits_past_old_deadline_then_sends_once(self, sleep):
        with Bridge('http://127.0.0.1:1') as server:
            def reply(**kw):
                out = Mock()
                out.read.return_value = json.dumps(dict(model=MODEL, **kw))
                return nullcontext(out)
            server.opener = Mock()
            busy = reply(status='ok', warming=False, live=dict(connections=1, waiting=1))
            free = reply(status='ok', warming=False, live=dict(connections=0, waiting=0))
            server.opener.open.side_effect = [busy] * 20 + [free, reply()]
            server.complete(dict(max_tokens=32768), float('inf'))
            self.assertEqual(sleep.call_count, 20)
            self.assertEqual(server.opener.open.call_count, 22)
            self.assertEqual(server.opener.open.call_args.kwargs['timeout'], 1800)
            self.assertEqual(WAIT_SECONDS, 600)
            with self.assertRaises(BridgeError):
                server.complete(dict(max_tokens=32768), 0)
            self.assertEqual(server.opener.open.call_count, 22)
