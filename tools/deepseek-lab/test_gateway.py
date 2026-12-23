import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, build_opener, ProxyHandler
from uuid import uuid4

from bridge import Bridge, BridgeError, MODEL, events


class GatewayTests(unittest.TestCase):
    def test_model_mismatch_and_disconnected_reply_release_the_lane_without_replay(self):
        attempts = []

        class Upstream(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(dict(model=MODEL, status='ok', warming=False,
                    max_batch_size=3, live=dict(waiting=0, connections=0, decode_tokens_per_second=0,
                                                 prefill_tokens_per_second=0))).encode())

            def do_POST(self):
                attempts.append(self.rfile.read(int(self.headers['Content-Length'])))
                self.send_response(200)
                if len(attempts) == 2:
                    self.send_header('Content-Length', '4096')
                    self.end_headers()
                    self.wfile.write(b'{"choices":[{"message":{"content":"partial')
                    self.close_connection = True
                    return
                self.end_headers()
                model = 'unexpected' if len(attempts) == 1 else MODEL
                self.wfile.write(json.dumps(dict(model=model, choices=[dict(finish_reason='stop',
                    message=dict(content='complete reply'))])).encode())

        with ThreadingHTTPServer(('127.0.0.1', 0), Upstream) as upstream, \
                Bridge(f'http://127.0.0.1:{upstream.server_port}') as bridge:
            for server in (upstream, bridge):
                threading.Thread(target=server.serve_forever, daemon=True).start()
            body = dict(model=MODEL, input=[dict(role='user', content='synthetic prompt')])
            request = Request(f'http://127.0.0.1:{bridge.server_port}/v1/responses',
                              json.dumps(body).encode(), {'Authorization': 'Bearer ' + bridge.secret})
            client = build_opener(ProxyHandler({}))
            try:
                for expected in (1, 2):
                    with self.assertRaises(HTTPError) as error:
                        client.open(request, timeout=5)
                    failed = error.exception.read()
                    self.assertNotIn(b'partial', failed)
                    self.assertNotIn(b'response.completed', failed)
                    self.assertEqual(len(attempts), expected)
                with client.open(request, timeout=5) as response:
                    self.assertIn(b'response.completed', response.read())
                self.assertEqual(len(attempts), 3)
            finally:
                bridge.shutdown()
                upstream.shutdown()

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
