import json
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock

from agent_tools import prepare_agents
from bridge import Bridge, BridgeError, events, translate, MODEL
from lanes import Lanes


def health(connections=0, waiting=0, limit=3):
    return dict(model=MODEL, status='ok', warming=False, max_batch_size=limit,
                live=dict(waiting=waiting, connections=connections, decode_tokens_per_second=1,
                          prefill_tokens_per_second=0))


class LanesTests(unittest.TestCase):
    def test_local_reservations_external_work_and_release(self):
        lanes = Lanes()
        with TemporaryDirectory() as d, ExitStack() as stack:
            root = Path(d)
            a, b, c, fourth = [stack.enter_context(lanes.request(root)) for _ in range(4)]
            self.assertFalse(lanes.admit(a, lambda: health(1), root))
            self.assertFalse(lanes.admit(b, lambda: health(), root))
            self.assertTrue(lanes.admit(a, lambda: health(), root))
            self.assertFalse(lanes.admit(b, lambda: health(2), root))
            self.assertFalse(lanes.admit(b, lambda: health(1, waiting=1), root))
            self.assertTrue(lanes.admit(b, lambda: health(1), root))
            self.assertFalse(lanes.admit(c, lambda: health(2, limit=2), root))
            self.assertTrue(lanes.admit(c, lambda: health(2), root))
            self.assertFalse(lanes.admit(fourth, lambda: health(0, limit=8), root))
            meter = json.loads((root/'lanes.json').read_text())
            self.assertEqual([meter[k] for k in ['active','limit','queued']], [3,3,1])
        self.assertFalse(lanes.pending)
        self.assertEqual(lanes.active, 0)

    def test_real_overlap_and_failure_cleanup(self):
        with Bridge('http://127.0.0.1:1') as server, ThreadPoolExecutor(max_workers=3) as workers:
            server.health = lambda: health(server.lanes.active)
            barrier = threading.Barrier(3, timeout=4)
            server.generate = lambda data, ready: barrier.wait()
            self.assertEqual(sorted(workers.map(server.complete, [{}, {}, {}])), [0, 1, 2])
            server.generate = Mock(side_effect=TimeoutError)
            with self.assertRaises(TimeoutError):
                server.complete({})
            self.assertEqual(server.lanes.active, 0)
            stopped = threading.Event()
            stopped.set()
            with self.assertRaises(ConnectionAbortedError):
                server.complete({}, stopped=stopped)
            self.assertFalse(server.lanes.pending)
            server.generate.assert_called_once()

    def test_v1_parent_child_policy_and_namespace_roundtrip(self):
        tools = [dict(type='function', name=name) for name in ('spawn_agent','wait_agent','other')]
        body = dict(model=MODEL, client_metadata=dict(turn_id='t', root_turn_id='t'),
                    input=[dict(role='user', content='test')], parallel_tool_calls=True,
                    tools=[dict(type='namespace', name='multi_agent_v1', tools=tools),
                           dict(type='namespace', name='unrelated', tools=tools)])
        parent, routes = prepare_agents(body)
        self.assertEqual(set(routes), {'spawn_agent', 'wait_agent'})
        self.assertIn('spawn_agent', parent['instructions'])
        self.assertTrue(translate(parent)['parallel_tool_calls'])
        child, routes_child = prepare_agents(dict(body, client_metadata=dict(turn_id='child', root_turn_id='t')))
        self.assertEqual(routes_child, {})
        self.assertEqual(child['tools'], [])
        calls = [dict(id=str(i), function=dict(name='spawn_agent', arguments={'message': str(i)})) for i in range(2)]
        result = dict(choices=[dict(finish_reason='tool_calls', message=dict(tool_calls=calls))])
        out = list(events(result, set(routes), routes=routes))
        self.assertEqual([e['item']['namespace'] for e in out[1:3]], ['multi_agent_v1']*2)
        calls[0]['function']['arguments'] = '{"model":"another-provider"}'
        with self.assertRaises(BridgeError):
            next(events(result, set(routes), routes=routes))
