"""Start an isolated hub, runner and Codex. No user auth files or existing chat IDs."""
import argparse
import json
import os
import secrets
import socket
import subprocess as sp
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path
from urllib.request import Request, urlopen
from urllib.error import HTTPError, URLError

from bridge import Adapter, Bridge, MODEL, ThreadingHTTPServer, events

parser = argparse.ArgumentParser()
parser.add_argument('binary', type=Path)
parser.add_argument('codex', type=Path)
parser.add_argument('origin')
mode = parser.add_mutually_exclusive_group()
parser.add_argument('--source', choices=('legacy', 'closed', 'current', 'archive'), default='current')
mode.add_argument('--dry-run', action='store_true')
mode.add_argument('--interactive', action='store_true',
                  help='Pause before forking so you can use the isolated browser on the Mac')
args = parser.parse_args()
if not __debug__ or sys.platform != 'darwin':
    raise SystemExit('Use macOS with Python assertions enabled')
if (Path.home()/'.local/bin/hapi').exists() and args.binary.samefile(Path.home()/'.local/bin/hapi'):
    raise SystemExit('Pass a separately compiled test binary')
os.umask(0o077)
lab = Path(tempfile.mkdtemp(dir='/private/tmp', prefix='cx-fork-'))
print('lab', lab)
home, project = lab/'.codex', lab/'scratch'
for d in (home, project, lab/'.hapi', lab/'tmp'):
    d.mkdir()
source = ['Archive tag ' + secrets.token_hex(5), 'Ledger label ' + secrets.token_hex(5),
          'Backup code ' + secrets.token_hex(5)]
answers = ['Receipt ' + secrets.token_hex(5) for _ in source]
prior = secrets.token_hex(8)
(project/'archive.txt').write_text(prior+'\n')
proof = secrets.token_hex(8)
transcript = [part for pair in zip(source, answers) for part in pair]
counter = []


class Seed(Adapter):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        prompts = json.dumps(body.get('input', []))
        indexes = [i for i, s in enumerate(source) if s in prompts]
        if not indexes or 'proof.txt' in prompts:
            return self.send_error(400)
        index = max(indexes)
        if index == 1 and prior not in prompts:
            tool = dict(id='seed_'+uuid.uuid4().hex, type='function',
                        function=dict(name='exec_command', arguments=json.dumps({'cmd': 'cat archive.txt'})))
            reply = dict(choices=[dict(finish_reason='tool_calls', message=dict(tool_calls=[tool]))])
        else:
            counter.append(index)
            reply = dict(choices=[dict(finish_reason='stop', message=dict(content=answers[index]))])
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for event in events(reply, {'exec_command'}):
            self.wfile.write(('event: ' + event['type'] + '\ndata: ' + json.dumps(event) + '\n\n').encode())


seed = ThreadingHTTPServer(('127.0.0.1', 0), Seed)
bridge = Bridge(args.origin)
seen, calls, final_checks = [], [], []


def verify(data):
    if len(seen) >= 3:
        raise ValueError('Lab call limit')
    messages = data['messages']
    matches = [(m['role'], t) for m in messages for t in transcript if t in (m.get('content') or '')]
    print('history', len(matches), 'of', len(transcript), 'tools',
          [t['function']['name'] for t in data['tools']][:16], 'tool result',
          any(m['role'] == 'tool' and proof in m['content'] for m in messages))
    assert matches == [('assistant' if i%2 else 'user', t) for i, t in enumerate(transcript)]
    assert any(m['role'] == 'tool' and prior in m['content'] for m in messages)
    assert any(c['function']['name'] == 'exec_command' and 'archive.txt' in c['function']['arguments']
               for m in messages for c in m.get('tool_calls', []))
    if not seen:
        assert proof not in json.dumps(data)
    print('prior tool and random output intact')
    seen.append(messages)


def audit(data, output):
    for event in output:
        item = event.get('item', {})
        if item.get('type') == 'function_call':
            print('native tool request', item['name'], str(item['arguments'])[:135])
            args_json = json.loads(item['arguments'])
            assert item['name'] == 'exec_command' and args_json['cmd'] == 'cat proof.txt'
            assert set(args_json) <= {'cmd', 'workdir', 'yield_time_ms', 'max_output_tokens', 'tty', 'login'}
            assert Path(args_json.get('workdir', project)).resolve() == project.resolve()
            calls.append(item['name'])
        if item.get('type') == 'message':
            answer = item['content'][0]['text']
            required = [t.split()[-1] for t in transcript] + [prior, proof]
            print('answer contains expected values', [t in answer for t in required])
            final_checks.append(all(t in answer for t in required))


bridge.check, bridge.observe = verify, audit
for server in (bridge, seed):
    threading.Thread(target=server.serve_forever, daemon=True).start()
(home/'config.toml').write_text(f'''model = "gpt-5.4"
model_provider = "fixture"
approval_policy = "on-request"
sandbox_mode = "read-only"
check_for_update_on_startup = false
[model_providers.fixture]
name = "Local synthetic source"
base_url = "http://127.0.0.1:{seed.server_port}/v1"
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
[analytics]
enabled = false
[feedback]
enabled = false
''')
provider = lab/'.hapi'/'deepseek1214'
provider.mkdir()
if args.source == 'archive':
    import shutil
    shutil.copy2(Path(__file__).with_name('archive.py'), provider/'archive.py')
    (provider/'archive-python').symlink_to(sys.executable)
(provider/'provider.json').write_text(json.dumps(dict(port=bridge.server_port, secret=bridge.secret)))
with socket.socket() as sock:
    sock.bind(('127.0.0.1', 0))
    port = str(sock.getsockname()[1])
url = 'http://127.0.0.1:' + port
env = dict(HOME=str(lab), TMPDIR=str(lab/'tmp')+'/', HAPI_HOME=str(lab/'.hapi'), HAPI_API_URL=url,
           HAPI_PUBLIC_URL=url, HAPI_LISTEN_PORT=port, HAPI_LISTEN_HOST='127.0.0.1', CLI_API_TOKEN=uuid.uuid4().hex,
           HAPI_DISABLE_VERSION_HANDOFF='1', HAPI_CODEX_AUTO_ACCOUNT_SYNC='0',
           CODEX_HOME=str(home), HAPI_CODEX_APP_SERVER_BIN=str(args.codex.resolve()), USER=os.environ['USER'],
           PATH='/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', LANG='en_US.UTF-8', SHELL='/bin/zsh')
processes = []
token = ''


def launch(name, *options):
    with (lab/(name+'.log')).open('w') as log:
        p = sp.Popen([args.binary.resolve(), *options], env=env, cwd=project, stdin=sp.DEVNULL, stdout=log,
                     stderr=log, start_new_session=True)
        processes.append(p)
        print(name, p.pid)


def api(path, body=None):
    headers = {'Content-Type':'application/json'}
    if token:
        headers['Authorization'] = 'Bearer '+token
    try:
        with urlopen(Request(url+'/api/'+path, json.dumps(body).encode() if body is not None else None, headers),
                     timeout=100) as response:
            return json.loads(response.read() or '{}')
    except HTTPError as exc:
        print(path, exc.code, exc.read().decode()[:240])
        raise


def wait(fn, seconds=30):
    end = time.time()+seconds
    while time.time() < end:
        try:
            result = fn()
            if result:
                return result
        except URLError:
            pass
        time.sleep(.5)
    raise TimeoutError('Lab check timed out')


def session(sid):
    return api('sessions/'+sid)['session']


def messages(sid):
    return json.dumps(api('sessions/'+sid+'/messages')['messages'])


def has_transcript(sid):
    history = messages(sid)
    return all(x in history for x in transcript)


def send(sid, text):
    api('sessions/'+sid+'/messages', dict(text=text, localId=str(uuid.uuid4()), deliveryMode='queue'))


try:
    launch('hub', 'hub', '--no-relay')
    token = wait(lambda: api('auth', {'accessToken':env['CLI_API_TOKEN']})['token'], 12)
    assert not api('sessions')['sessions']
    launch('runner', 'runner', 'start-sync')
    mid = wait(lambda: next((m['id'] for m in api('machines')['machines'] if m['active']), None))
    if args.source == 'legacy':
        (provider/'provider.json').rename(provider/'held.json')
    sid = api('machines/'+mid+'/spawn', dict(directory=str(project), agent='codex', startingMode='remote',
                                             permissionMode='read-only', yolo=False))['sessionId']
    if args.source == 'legacy':
        (provider/'held.json').rename(provider/'provider.json')
    for index, prompt in enumerate(source):
        send(sid, prompt)
        wait(lambda: answers[index] in messages(sid))
        wait(lambda: not session(sid)['thinking'])
        print('seed turn', index+1, 'complete')
    time.sleep(1)
    parent = session(sid)
    print('parent', sid, parent['metadata']['capabilities'].get('deepSeekFork'), parent.get('permissionMode'))
    thread = parent['metadata']['codexSessionId']
    old = next((home/'sessions').rglob('*'+thread+'.jsonl')).read_bytes()
    (project/'archive.txt').unlink()
    if args.interactive:
        print('Private lab', url+'/sessions/'+sid, 'Login token file', lab/'login.txt')
        (lab/'login.txt').write_text(env['CLI_API_TOKEN'])
        print('Use the chat menu to fork. The interactive test accepts only the verified history and cat proof.txt.')
        (project/'proof.txt').write_text(proof+'\n')
        input('Press Enter here to shut down the lab. ')
        raise SystemExit()
    payload = dict(targetProvider='deepseek1214')
    if args.source == 'archive':
        payload['searchableHistory'] = True
        # Seed a compacted tool result in the disposable profile only.
        original = next((home/'sessions').rglob('*'+thread+'.jsonl'))
        with original.open('a') as f:
            for kind, item in [('response_item', dict(type='function_call_output', output='Vaultneedle '+proof)),
                               ('compacted', dict(message='Synthetic recap')),
                               ('event_msg', dict(type='turn_aborted'))]:
                f.write(json.dumps(dict(type=kind, payload=item))+'\n')
        old = original.read_bytes()
    if args.source == 'legacy':
        assert not parent['metadata']['capabilities'].get('deepSeekFork')
    if args.source == 'closed':
        api('sessions/'+sid+'/archive', {})
        wait(lambda: not session(sid)['active'])
        payload.update(reopenForDeepSeek=True)
    pid = str(uuid.uuid4())
    payload['progressId'] = pid
    for _ in range(2):
        assert api('sessions/'+sid+'/fork', payload)['progressId'] == pid
    phases = []
    def poll():
        state = api('sessions/'+sid+'/fork-progress/'+pid)
        if not phases or phases[-1] != state['phase']:
            phases.append(state['phase'])
            print('progress', state['phase'])
        assert state['phase'] != 'failed', state
        return state.get('sessionId')
    fork = wait(poll, 95)
    assert phases[-1] == 'complete' and len(api('sessions')['sessions']) == 2
    assert session(sid)['active'] and session(sid)['metadata']['codexSessionId'] == thread
    if args.source == 'legacy':
        assert session(sid)['metadata']['hostPid'] == parent['metadata']['hostPid']
        assert session(fork)['metadata']['hostPid'] != parent['metadata']['hostPid']
        assert next((home/'sessions').rglob('*'+thread+'.jsonl')).read_bytes() == old
    print('verified source', args.source)
    child = session(fork)
    native = child['metadata']['codexSessionId']
    print('fork', fork, 'new thread', native != thread, 'model', child.get('model'), 'mode', child.get('permissionMode'))
    assert sid != fork and thread != native and child['metadata']['forkedFrom'] == sid
    assert child.get('permissionMode') == 'read-only'
    if args.source == 'archive':
        vault = lab/'.hapi'/'deepseek-archives'/fork
        stats = json.loads((vault/'manifest.json').read_text())
        assert (vault/'rollout.jsonl').read_bytes() == original.read_bytes() == old
        assert stats['compacted'] == stats['interrupted'] == 1
        assert child.get('model') == MODEL
        assert child['metadata']['hostPid'] != parent['metadata']['hostPid']
        assert session(sid)['metadata']['hostPid'] == parent['metadata']['hostPid']
        settings_path = 'sessions/' + fork + '/deepseek-reply'
        def set_limit(value):
            request = Request(url + '/api/' + settings_path, json.dumps(dict(tokens=value)).encode(),
                              {'Content-Type': 'application/json', 'Authorization': 'Bearer ' + token}, method='PUT')
            with urlopen(request, timeout=5) as response:
                return json.load(response)
        assert api(settings_path)['tokens'] == 32768
        assert set_limit(65536)['tokens'] == 65536
        bridge.settings_root = provider
        bridge.heartbeat = 0.35
        observed = []
        def local_request(data, deadline, ready, stopped):
            observed.append(data['max_tokens'])
            if len(observed) == 1:
                time.sleep(2)
                ready()
                time.sleep(2)
            else:
                ready()
            # The fixture cannot reach inference. Return a deterministic tool request.
            assert data['model'] == MODEL
            wire = json.dumps(data['messages'])
            assert all(t in wire for t in transcript)
            assert 'history.py' in wire
            if not calls:
                assert proof not in wire
                command = '/usr/bin/python3 -I "'+str(vault/'history.py')+'" search Vaultneedle'
                calls.append(command)
                tool = dict(id='local_'+uuid.uuid4().hex, type='function',
                    function=dict(name='exec_command', arguments=json.dumps(dict(cmd=command))))
                return dict(choices=[dict(finish_reason='tool_calls',message=dict(tool_calls=[tool]))])
            assert any(m['role']=='tool' and proof in m['content'] for m in data['messages'])
            return dict(choices=[dict(finish_reason='stop',message=dict(content='Verified '+proof))])
        bridge.check = lambda _: None
        bridge.observe = lambda *_: None
        bridge.complete = local_request
        send(fork, 'Find the test archive result.')
        wait(lambda: (api(settings_path)['progress'] or {}).get('phase') == 'waiting', 12)
        wait(lambda: (api(settings_path)['progress'] or {}).get('phase') == 'generating', 12)
        assert set_limit(16384)['tokens'] == 16384
        wait(lambda: 'Verified '+proof in messages(fork), 50)
        wait(lambda: not session(fork)['thinking'])
        assert proof not in messages(sid)
        assert observed[:2] == [65536, 16384], observed
        assert api(settings_path)['progress'] is None
        print('PASS per-chat limits, waiting, generating, tool follow-up and history')
        api('sessions/'+fork+'/archive', {})
        wait(lambda: not session(fork)['active'])
        api('sessions/'+fork+'/reopen', {})
        wait(lambda: session(fork)['active'])
        assert session(fork)['metadata']['codexSessionId'] == native and session(fork)['model'] == MODEL
        assert session(fork)['metadata']['deepSeekArchive']
        send(fork, 'Confirm the same result after reopening.')
        wait(lambda: messages(fork).count('Verified '+proof) >= 2, 50)
        wait(lambda: not session(fork)['thinking'])
        assert api(settings_path)['tokens'] == 16384 and observed[-1] == 16384
        print('PASS archive reopened on the same thread with saved limit and historical context')
    else:
        wait(lambda: has_transcript(fork), 12)
        print('all six messages in HAPI child')
    if not args.dry_run and args.source != 'archive':
        (project/'proof.txt').write_text(proof+'\n')
        prompt = ('Use the Codex shell tool to run exactly cat proof.txt in the current directory. '
                  'Use no other command. Reply with the six values from our three preceding exchanges '
                  '(my three labels and your three receipts, in chronological order), the earlier archive.txt '
                  'tool result from the conversation, and finally the contents of proof.txt.')
        send(fork, prompt)
        wait(lambda: seen, 24)
        wait(lambda: any(any(m['role']=='tool' and proof in m['content'] for m in ms) for ms in seen), 140)
        wait(lambda: not session(fork)['thinking'] and proof in messages(fork), 140)
        time.sleep(1)
        final = messages(fork)
        assert final_checks == [True]
        assert all(x.split()[-1] in final for x in transcript + [prior, proof])
        assert calls and counter == [0, 1, 2] and session(sid)['metadata']['codexSessionId'] == thread
        assert proof not in messages(sid)
        assert next((home/'sessions').rglob('*'+thread+'.jsonl')).read_bytes().startswith(old)
        print('PASS real Spark, Codex tool execution, original preserved', len(seen), calls)
finally:
    try:
        rows = api('sessions')['sessions'] if token else []
    except Exception:
        rows = []
    if token:
        for s in reversed(rows):
            print('end', s['id'][:8], s.get('active'), s.get('thinking'), s.get('pendingRequestsCount'))
            if s.get('active') and not s.get('thinking'):
                try:
                    api('sessions/'+s['id']+'/archive', {})
                except Exception:
                    print('test archive unavailable')
        time.sleep(2)
    for p in reversed(processes):
        if p.poll() is None:
            p.terminate()
            p.wait(timeout=8)
    for server in (seed, bridge):
        server.shutdown()
    print('test services stopped')
