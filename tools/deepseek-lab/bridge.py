"""Loopback Responses -> TensorFold adapter for the isolated Codex fork lab."""
import hmac
import re
import json
import secrets
import select
import socket
import threading
import time
import uuid
from archive_context import LARGE_REQUEST, MAX_TEXT, fit_request, project, registered_archive, wire
from reply_limits import WAIT_SECONDS, TIMEOUTS, capacity, publish, read_limit, thread_key
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, build_opener, ProxyHandler, HTTPRedirectHandler

MODEL = "DeepSeek-V4.1-Flash-1214"


def trusted_origin(value):
    """Require an explicit inference origin before passing any chat data upstream."""
    if isinstance(value, str) and not re.search(r'[\s\\?#]', value):
        parsed = urlsplit(value)
        if (parsed.scheme in ('http', 'https') and parsed.hostname
                and parsed.username is None and parsed.path in ('', '/')
                and not parsed.netloc.endswith(':') and parsed.port != 0):
            return value.rstrip('/')
    raise ValueError('Supply an HTTP(S) origin without credentials, query or path')



class BridgeError(ValueError):
    """Only constant, user-safe messages can cross the local API boundary."""
    def __init__(self, code, message, status=502):
        super().__init__(message)
        self.code, self.status = code, status


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def plain(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list) or any(p.get('type') not in ('input_text', 'output_text', 'text') for p in content):
        raise ValueError('Unsupported non-text history')
    return '\n'.join(p['text'] for p in content)


def translate(body):
    if body.get('model') != MODEL or body.get('previous_response_id'):
        raise ValueError('Expected explicit history and the designated model')
    messages = []
    if body.get('instructions'):
        messages.append(dict(role='system', content=body['instructions']))
    pending = set()
    for item in body['input']:
        kind = item.get('type', 'message')
        if kind == 'message':
            role = item['role']
            if role not in ('system', 'developer', 'user', 'assistant') or pending:
                raise ValueError('Unsupported message order')
            messages.append(dict(role='system' if role == 'developer' else role, content=plain(item['content'])))
        elif kind == 'function_call':
            call = dict(id=item['call_id'], type='function',
                        function=dict(name=item['name'], arguments=item['arguments']))
            if pending:
                messages[-1]['tool_calls'].append(call)
            else:
                messages.append(dict(role='assistant', content=None, tool_calls=[call]))
            pending.add(call['id'])
        elif kind == 'function_call_output' and item['call_id'] in pending:
            pending.remove(item['call_id'])
            messages.append(dict(role='tool', tool_call_id=item['call_id'], content=plain(item['output'])))
        elif kind == 'reasoning':
            # Provider-internal reasoning is not portable and must not be re-emitted as chat.
            continue
        else:
            raise ValueError('Unsupported history item: ' + str(kind))
    if pending:
        raise ValueError('Unfinished tool calls')
    tools = [dict(type='function', function={k: t[k] for k in ('name', 'description', 'parameters') if k in t})
             for t in body.get('tools', []) if t.get('type') == 'function']
    return dict(model=MODEL, messages=messages, tools=tools, stream=False, max_tokens=32768,
                reasoning_effort='low', parallel_tool_calls=False)


def events(result, allowed, rid=None):
    if not isinstance(result, dict) or not result.get('choices'):
        raise BridgeError('no_choice', 'DeepSeek returned no response choices.')
    choice = result['choices'][0]
    if choice.get('finish_reason') in ('length', 'max_tokens'):
        raise BridgeError('output_limit', 'DeepSeek reached the reply limit. No partial command was run. Continue in smaller steps.')
    if choice['finish_reason'] not in ('stop', 'tool_calls'):
        raise BridgeError('incomplete', 'DeepSeek returned an incomplete response. No partial command was run.')
    msg = choice['message']
    rid = rid or 'resp_' + uuid.uuid4().hex
    items = []
    seen = set()
    for call in msg.get('tool_calls') or []:
        func = call['function']
        if func.get('name') not in allowed:
            raise BridgeError('unknown_tool', 'DeepSeek requested a tool unavailable in this chat. The call was blocked.')
        if not isinstance(call.get('id'), str) or not call['id'] or call['id'] in seen:
            raise BridgeError('tool_id', 'DeepSeek returned a missing or duplicate tool ID. The calls were blocked.')
        seen.add(call['id'])
        args = func.get('arguments')
        try:
            if isinstance(args, str):
                args = json.loads(args)
            if not isinstance(args, dict):
                raise ValueError
            encoded = json.dumps(args, allow_nan=False, ensure_ascii=False)
        except (TypeError, ValueError):
            raise BridgeError('tool_arguments', 'DeepSeek returned invalid tool arguments. The call was blocked.') from None
        items.append(dict(type='function_call', id='fc_' + uuid.uuid4().hex, call_id=call['id'],
                          name=func['name'], arguments=encoded, status='completed'))
    if not items and choice['finish_reason'] == 'tool_calls':
        raise BridgeError('missing_call', 'DeepSeek indicated a tool request but supplied no call.')
    if not items and isinstance(msg.get('content'), str) and msg['content'].strip():
        items.append(dict(type='message', role='assistant', status='completed', id='msg_' + uuid.uuid4().hex,
                          content=[dict(type='output_text', text=msg['content'], annotations=[])]))
    if not items:
        raise BridgeError('empty_reply', 'DeepSeek returned no visible text or tool call.')
    usage = result.get('usage') or {}
    tokens = dict(input_tokens=usage.get('prompt_tokens', 0), output_tokens=usage.get('completion_tokens', 0),
                  total_tokens=usage.get('total_tokens', 0))
    yield dict(type='response.created', response=dict(id=rid, model=MODEL, status='in_progress', output=[]))
    for i, item in enumerate(items):
        yield dict(type='response.output_item.done', output_index=i, item=item)
    yield dict(type='response.completed', response=dict(id=rid, status='completed', model=MODEL, usage=tokens, output=items))


class Adapter(BaseHTTPRequestHandler):
    streaming = False

    def send_event(self, event):
        if not self.streaming:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-cache')
            self.end_headers()
            self.streaming = True
        self.wfile.write(('event: ' + event['type'] + '\ndata: ' + json.dumps(event) + '\n\n').encode())
        self.wfile.flush()

    def disconnected(self):
        sock = self.connection
        return bool(select.select([sock], [], [], 0)[0]) and not sock.recv(1, socket.MSG_PEEK)

    def run_live(self, data, key, rid):
        # The upstream is non-streaming. Keep Codex's SSE reader alive while
        # queued or generating, but never submit a cancelled queued request.
        started = int(time.time() * 1000)
        state = ['waiting']
        stopped, finished = threading.Event(), threading.Event()
        result = []

        def run():
            try:
                deadline = time.monotonic() + WAIT_SECONDS
                while not stopped.is_set():
                    if time.monotonic() >= deadline:
                        raise BridgeError('bridge_busy', 'Mac bridge queue timed out. No model request was sent.', 503)
                    if self.server.gate.acquire(timeout=1):
                        try:
                            def ready():
                                if stopped.is_set() or self.disconnected():
                                    raise ConnectionAbortedError()
                                state[0] = 'generating'
                            result.append(self.server.complete(data, deadline, ready, stopped))
                        finally:
                            self.server.gate.release()
                        return
            except Exception as error:
                result.append(error)
            finally:
                finished.set()

        threading.Thread(target=run, daemon=True).start()
        try:
            while not finished.wait(self.server.heartbeat):
                if self.disconnected():
                    raise ConnectionAbortedError()
                publish(self.server.settings_root, key, state[0], started, data['max_tokens'])
                event = 'response.in_progress' if self.streaming else 'response.created'
                self.send_event(dict(type=event, response=dict(id=rid, model=MODEL, status='in_progress', output=[])))
            if not result or isinstance(result[0], Exception):
                raise result[0] if result else ConnectionAbortedError()
            return result[0]
        finally:
            stopped.set()
            publish(self.server.settings_root, key, None, started, data['max_tokens'])

    def log_message(self, *args):
        pass

    def reject(self, status, message, code='invalid_request'):
        data = json.dumps({'error': {'message': message, 'code': code,
                                    'type': 'server_error' if status >= 500 else 'invalid_request_error'}}).encode()
        self.send_response(status)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if self.path != '/v1/responses' or not hmac.compare_digest(
                self.headers.get('Authorization', ''), 'Bearer ' + self.server.secret):
            return self.send_error(403)
        try:
            length = int(self.headers.get('Content-Length', '0'))
        except ValueError:
            return self.send_error(400)
        maximum = LARGE_REQUEST if self.server.archive_threads else 8_000_000
        if not 0 < length <= maximum:
            return self.reject(413, 'This request exceeds the local DeepSeek bridge limit. Use a searchable archive copy.')
        if self.headers.get('Content-Encoding', 'identity') != 'identity':
            return self.reject(415, 'Compressed request bodies are unsupported.')
        live = self.server.settings_root is not None
        slot = self.server.slots if live else self.server.gate
        if not slot.acquire(False):
            return self.reject(409, 'The Mac bridge is handling another request. Wait until it finishes.', 'bridge_busy')
        phase = 'input'
        started = time.monotonic()
        result = None
        rid = 'resp_' + uuid.uuid4().hex
        try:
            self.connection.settimeout(30)
            body = json.loads(self.rfile.read(length))
            archive = registered_archive(body, self.server.archive_threads)
            if length > 8_000_000 and not archive:
                return self.reject(413, 'Large native history needs a registered searchable archive.')
            if archive:
                body = project(body, archive)
            data = translate(body)
            key = thread_key(body)
            data['max_tokens'] = read_limit(self.server.settings_root, key)
            if archive:
                data = fit_request(data, body['prompt_cache_key'])
                if len(wire(data)) > MAX_TEXT:
                    return self.reject(413, 'The current request and required instructions alone are too large. Split the message or attach large text as a file.')
            self.server.check(data)
            phase = 'upstream'
            result = self.run_live(data, key, rid) if live else self.server.complete(data)
            phase = 'reply'
            output = list(events(result, {t['function']['name'] for t in data['tools']}, rid))
            self.server.observe(data, output)
            phase = 'delivery'
            for event in (output[1:] if self.streaming else output):
                self.send_event(event)
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            return
        except Exception as exc:
            if isinstance(exc, BridgeError):
                failure = exc
            elif isinstance(exc, HTTPError):
                failure = BridgeError('upstream_http', f'Spark returned HTTP {exc.code}. Check the inference service.')
                exc.close()
            elif isinstance(exc, TimeoutError) or isinstance(getattr(exc, 'reason', None), TimeoutError):
                failure = BridgeError('timeout', f'DeepSeek bridge timed out during {phase}.', 504)
            elif isinstance(exc, (URLError, ConnectionError)):
                failure = BridgeError('connection', f'Connection failed during {phase}. Check the Mac and Spark connection.')
            elif phase == 'input':
                failure = BridgeError('history_format', 'The Mac bridge could not translate this Codex history.', 422)
            else:
                failure = BridgeError('response_format', f'Unexpected DeepSeek data during {phase}.')
            usage = result.get('usage') if isinstance(result, dict) else None
            tokens = usage.get('completion_tokens') if isinstance(usage, dict) else None
            print(time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), phase, failure.code,
                  type(exc).__name__, failure.status, round(time.monotonic() - started, 2),
                  tokens if isinstance(tokens, int) else '-', flush=True)
            if phase != 'delivery':
                if self.streaming:
                    self.send_event(dict(type='response.failed', response=dict(id=rid, model=MODEL, status='failed',
                                    output=[], error=dict(code=failure.code, message=str(failure)))))
                    return
                return self.reject(failure.status, str(failure), failure.code)
        finally:
            slot.release()


class Bridge(ThreadingHTTPServer):
    def __init__(self, origin, port=0):
        super().__init__(('127.0.0.1', port), Adapter)
        self.origin = origin.rstrip('/')
        self.secret = secrets.token_hex(32)
        self.gate = threading.Lock()
        self.slots = threading.BoundedSemaphore(4)
        self.settings_root = None
        self.heartbeat = 5
        self.archive_threads = {}
        self.opener = build_opener(ProxyHandler({}), NoRedirect())
        self.check = lambda data: None
        self.observe = lambda data, output: None

    def provider(self):
        return f'''[model_providers.deepseek1214]
name = "Spark DeepSeek"
base_url = "http://127.0.0.1:{self.server_port}/v1"
wire_api = "responses"
experimental_bearer_token = "{self.secret}"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
'''

    def complete(self, data, deadline=None, ready=None, stopped=None):
        quiet = None
        for _ in range(WAIT_SECONDS // 2 if deadline is not None else 10):
            if stopped and stopped.is_set():
                raise ConnectionAbortedError()
            if deadline is not None and time.monotonic() >= deadline:
                raise BridgeError('busy', 'Spark stayed busy for ten minutes. No model request was sent.', 503)
            with self.opener.open(self.origin + '/health', timeout=5) as r:
                status = json.load(r)
            if status['model'] != MODEL or status.get('status') != 'ok':
                raise BridgeError('not_ready', 'Spark is unavailable or the expected DeepSeek model is not loaded.', 503)
            available, quiet = capacity(status, quiet, time.monotonic())
            if available:
                break
            time.sleep(2)
        else:
            raise BridgeError('busy', 'Spark is busy. This request was not sent to the model.', 503)
        request = Request(self.origin + '/v1/chat/completions', wire(data),
                          {'Content-Type': 'application/json'})
        if ready:
            ready()
        with self.opener.open(request, timeout=TIMEOUTS[data['max_tokens']]) as response:
            result = json.load(response)
        if result.get('model') != MODEL:
            raise BridgeError('wrong_model', 'Spark returned a different model than requested.')
        return result


if __name__ == '__main__':
    import argparse
    import os
    from pathlib import Path

    parser = argparse.ArgumentParser(description='Start a dedicated Codex lab adapter')
    parser.add_argument('origin', help='Trusted TensorFold origin, with no /v1 suffix')
    parser.add_argument('config', type=Path, help='New private TOML snippet, never an existing config')
    args = parser.parse_args()
    try:
        args.origin = trusted_origin(args.origin)
    except ValueError as exc:
        parser.error(str(exc))
    os.umask(0o077)
    with Bridge(args.origin) as adapter:
        with args.config.open('x', encoding='utf-8') as file:
            file.write(adapter.provider())
        print('Loopback provider configuration written to', args.config, flush=True)
        try:
            adapter.serve_forever()
        except KeyboardInterrupt:
            pass
