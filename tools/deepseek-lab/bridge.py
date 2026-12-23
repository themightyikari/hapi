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
from agent_tools import V1_HINT, V2_HINT, V2_WAIT_HINT, is_v2, prepare_agents, spawn_arguments, validate_v2_wait
from archive_context import LARGE_REQUEST, MAX_TEXT, fit_request, project, registered_archive, text_parts, wire
from lanes import Lanes
from reply_limits import WAIT_SECONDS, TIMEOUTS, publish, read_limit, thread_key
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


# Detect a leaked tool block, never parse its contents into executable calls.
_TOOL_BLOCK = re.compile(r'<[|｜]DSML[|｜]\s*(?:(?:function_|tool_)?calls\s*>|invoke\s+name\s*=)', re.I)


def printed_call(text):
    if isinstance(text, str):
        start = fences = 0
        for match in _TOOL_BLOCK.finditer(text):
            fences += text.count('```', start, match.start())
            start = match.end()
            if not fences % 2 and not text.endswith('`', 0, match.start()):
                return match
    return None


def translate(body):
    if body.get('model') != MODEL or body.get('previous_response_id'):
        raise ValueError('Expected explicit history and the designated model')
    messages = []
    if body.get('instructions'):
        messages.append(dict(role='system', content=body['instructions']))
    pending = set()
    reports = []
    for item in body['input']:
        kind = item.get('type', 'message')
        if kind == 'message':
            role = item['role']
            if role not in ('system', 'developer', 'user', 'assistant') or pending:
                raise ValueError('Unsupported message order')
            text = plain(item['content'])
            # Preserve the transcript on disk. Don't prime the model to imitate a failed call.
            if role == 'assistant' and (leak := printed_call(text)):
                text = text[:leak.start()] + '[Unexecuted tool markup omitted. No tool ran from that text.]'
            messages.append(dict(role='system' if role == 'developer' else role, content=text))
        elif kind == 'agent_message':
            # Mailbox deliveries are data. Keep them out of the instruction roles
            # and never split an outstanding tool call from its results.
            report = dict(author=item.get('author'), recipient=item.get('recipient'),
                          text=text_parts(item['content']))
            (reports if pending else messages).append(dict(
                role='assistant', content='[Agent report] ' + json.dumps(report, ensure_ascii=False)))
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
            if not pending and reports:
                messages.extend(reports)
                reports.clear()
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
                reasoning_effort='low', parallel_tool_calls=body.get('parallel_tool_calls') is True)


def events(result, allowed, rid=None, routes=None):
    if not isinstance(result, dict) or not result.get('choices'):
        raise BridgeError('no_choice', 'DeepSeek returned no response choices.')
    choice = result['choices'][0]
    if choice.get('finish_reason') in ('length', 'max_tokens'):
        raise BridgeError('output_limit', 'DeepSeek reached the reply limit. No partial command was run. Continue in smaller steps.')
    if choice['finish_reason'] not in ('stop', 'tool_calls'):
        raise BridgeError('incomplete', 'DeepSeek returned an incomplete response. No partial command was run.')
    msg = choice['message']
    if printed_call(msg.get('content')):
        raise BridgeError('printed_call', 'DeepSeek printed tool markup. No tools from this response were run.')
    rid = rid or 'resp_' + uuid.uuid4().hex
    items = []
    seen = set()
    spawns = 0
    task_names = set()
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
            try:
                if func['name'] == 'spawn_agent':
                    spawns += 1
                    if spawns > 2:
                        raise ValueError
                    args = spawn_arguments(args, routes, task_names)
                elif func['name'] == 'wait_agent' and is_v2(routes):
                    validate_v2_wait(args)
            except ValueError:
                if func['name'] == 'wait_agent':
                    raise BridgeError('wait_format', 'Invalid wait_agent arguments. No tools from this response were run. '
                                      'Check existing agent reports before continuing.') from None
                raise BridgeError('spawn_format', 'Invalid spawn_agent request. No tools from this response were run.') from None
            encoded = json.dumps(args, allow_nan=False, ensure_ascii=False)
        except BridgeError:
            raise
        except (TypeError, ValueError):
            raise BridgeError('tool_arguments', 'DeepSeek returned invalid tool arguments. The call was blocked.') from None
        items.append(dict(type='function_call', id='fc_' + uuid.uuid4().hex, call_id=call['id'],
                          name=func['name'], arguments=encoded, status='completed'))
        namespace = (routes or {}).get(func['name'])
        if namespace:
            items[-1]['namespace'] = namespace
        if namespace == 'collaboration' and func['name'] in ('spawn_agent', 'send_message', 'followup_task'):
            # The local completion emitted plaintext arguments. Codex distinguishes
            # an explicit empty list from an absent provider encryption marker.
            items[-1]['encrypted_function_args'] = []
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


def checked_reply(data, generate, rid, routes):
    """Retry a formatting failure once, before emitting any actionable event."""
    request = data
    for attempt in range(2):
        allowed = {t['function']['name'] for t in request['tools']}
        result = generate(request)
        try:
            return result, list(events(result, allowed, rid, routes))
        except BridgeError as exc:
            if attempt or not allowed or exc.code not in ('printed_call', 'spawn_format', 'wait_format'):
                raise
            # Never put the malformed output back into the model's input.
            correction = (
                'The previous response had an invalid tool format and was discarded. No tools ran from it. '
                'Answer the original request. If a tool is needed, use one structured function call '
                'from the supplied tools, with no tool syntax in the visible text. Otherwise answer in plain text.'
            )
            tools = data['tools']
            if exc.code == 'wait_format':
                # An invalid wait must not trigger a second launch of the same work.
                correction += ' The wait_agent arguments were invalid. ' + V2_WAIT_HINT
                tools = [t for t in tools if t['function']['name'] != 'spawn_agent']
            elif 'spawn_agent' in allowed:
                correction += ' ' + (V2_HINT if is_v2(routes) else V1_HINT)
            messages = list(data['messages'])
            if messages and messages[0]['role'] == 'system':
                messages[0] = dict(messages[0], content=messages[0]['content'] + '\n\n' + correction)
            else:
                messages.insert(0, dict(role='system', content=correction))
            request = dict(data, messages=messages, tools=tools, parallel_tool_calls=False)
            if len(wire(request)) > MAX_TEXT and len(wire(data)) <= MAX_TEXT:
                raise
            print('DeepSeek format retry:', exc.code, 'spawn_available:',
                  any(t['function']['name'] == 'spawn_agent' for t in tools), flush=True)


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

    def run_live(self, data, key, rid, routes):
        # The upstream is non-streaming. Keep Codex's SSE reader alive while
        # queued or generating, but never submit a cancelled queued request.
        started = int(time.time() * 1000)
        state = ['waiting']
        stopped, finished = threading.Event(), threading.Event()
        result = []

        def run():
            try:
                deadline = time.monotonic() + WAIT_SECONDS
                def ready():
                    if stopped.is_set() or self.disconnected():
                        raise ConnectionAbortedError()
                    state[0] = 'generating'
                def generate(request):
                    state[0] = 'waiting'
                    return self.server.complete(request, deadline, ready, stopped)
                result.append(checked_reply(data, generate, rid, routes))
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
            body, routes = prepare_agents(body)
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
            result, output = (self.run_live(data, key, rid, routes) if live
                              else checked_reply(data, self.server.complete, rid, routes))
            phase = 'reply'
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
        self.lanes = Lanes()
        self.gate = threading.Lock()
        self.next_sample = 0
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

    def health(self):
        with self.opener.open(self.origin + '/health', timeout=5) as r:
            status = json.load(r)
        if status.get('model') != MODEL or status.get('status') != 'ok':
            raise BridgeError('not_ready', 'Spark is unavailable or the expected DeepSeek model is not loaded.', 503)
        return status

    def service_actions(self):
        if self.settings_root and time.monotonic() >= self.next_sample:
            self.next_sample = time.monotonic() + 5
            def poll():
                if not self.lanes.lock.acquire(False):
                    return
                try:
                    if not self.lanes.pending:
                        self.lanes.observe(self.health(), self.settings_root)
                except Exception:
                    pass  # The hub expires stale meter data.
                finally:
                    self.lanes.lock.release()
            threading.Thread(target=poll, daemon=True).start()

    def complete(self, data, deadline=None, ready=None, stopped=None):
        with self.lanes.request(self.settings_root) as ticket:
            for _ in range(WAIT_SECONDS // 2 if deadline is not None else 10):
                if stopped and stopped.is_set():
                    raise ConnectionAbortedError()
                if deadline is not None and time.monotonic() >= deadline:
                    break
                if self.lanes.admit(ticket, self.health, self.settings_root):
                    if stopped and stopped.is_set():
                        raise ConnectionAbortedError()
                    if deadline is not None and time.monotonic() >= deadline:
                        break
                    return self.generate(data, ready)
                if stopped:
                    stopped.wait(2)
                else:
                    time.sleep(2)
            raise BridgeError('busy', 'Spark stayed busy. No model request was sent.', 503)

    def generate(self, data, ready):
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
