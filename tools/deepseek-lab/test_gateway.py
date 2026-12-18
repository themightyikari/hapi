import json
import threading
import unittest
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler
from uuid import uuid4

from bridge import Bridge, BridgeError, MODEL, events


class GatewayTests(unittest.TestCase):
    def test_rejects_partial_and_invalid_calls_before_emitting_any_events(self):
        good = dict(id='a', function=dict(name='exec_command', arguments='{}'))
        for code, finish, calls in [
            ('output_limit', 'length', [good]),
            ('tool_id', 'tool_calls', [good, good]),
            ('unknown_tool', 'tool_calls', [good, dict(id='b', function=dict(name='other', arguments='{}'))]),
            ('tool_arguments', 'tool_calls', [good, dict(id='b', function=dict(name='exec_command', arguments='{'))]),
            ('empty_reply', 'stop', []),
            ('missing_call', 'tool_calls', [])
        ]:
            result = dict(choices=[dict(finish_reason=finish, message=dict(tool_calls=calls))])
            with self.assertRaises(BridgeError) as err:
                next(events(result, {'exec_command'}))
            self.assertEqual(err.exception.code, code)

    def test_object_arguments_are_encoded_once(self):
        call = dict(id='a', function=dict(name='exec_command', arguments={'cmd': 'echo test'}))
        result = dict(choices=[dict(finish_reason='tool_calls', message=dict(tool_calls=[call]))])
        out = list(events(result, {'exec_command'}))
        self.assertEqual(json.loads(out[1]['item']['arguments']), {'cmd': 'echo test'})

    def test_gateway_error_and_followup(self):
        with Bridge('http://127.0.0.1:1') as server:
            thread = str(uuid4())
            server.archive_threads = {thread: str(uuid4())}
            threading.Thread(target=server.serve_forever, daemon=True).start()
            body = dict(model=MODEL, client_metadata=dict(thread_id=thread), prompt_cache_key=thread,
                        input=[dict(role='user', content='test')])
            request = Request(f'http://127.0.0.1:{server.server_port}/v1/responses', json.dumps(body).encode(),
                              {'Authorization': 'Bearer ' + server.secret})
            client = build_opener(ProxyHandler({}))
            limits = []

            def complete(data):
                limits.append(data['max_tokens'])
                if len(limits) == 1:
                    return dict(choices=[dict(finish_reason='length', message=dict(content='private'))])
                return dict(choices=[dict(finish_reason='stop', message=dict(content='success'))])

            server.complete = complete
            try:
                with self.assertRaises(HTTPError) as err:
                    client.open(request, timeout=3)
                error = json.loads(err.exception.read())['error']
                self.assertEqual(error['code'], 'output_limit')
                self.assertNotIn('private', str(error))
                with client.open(request, timeout=3) as response:
                    self.assertIn(b'response.completed', response.read())
                self.assertEqual(limits, [32768, 32768])
            finally:
                server.shutdown()
