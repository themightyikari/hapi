"""Exercise the installed DSH ACP runtime against a disposable loopback model."""
import json
import os
import pathlib
import queue
import subprocess
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == '/v1/chat/completions', self.path
        data = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        requests.append(data['messages'])
        if len(requests) == 1:
            ready.set()
            if with_hapi:
                (project / 'ready').touch()
                for _ in range(500):
                    if (project / 'release').exists():
                        break
                    if release.wait(.05):
                        return
                else:
                    raise TimeoutError('no steer acknowledgement')
            else:
                assert release.wait(25)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()
        for delta, finish in [({'role': 'assistant', 'content': 'STEP_OK'}, None), ({}, 'stop')]:
            payload = dict(id='chatcmpl-test', model='mock', object='chat.completion.chunk',
                           created=1800000000, choices=[dict(index=0, delta=delta, finish_reason=finish)])
            self.wfile.write(('data: ' + json.dumps(payload) + '\n\n').encode())
        self.wfile.write(b'data: [DONE]\n\n')


def send(i, method, **params):
    proc.stdin.write(json.dumps(dict(jsonrpc='2.0', id=i, method=method, params=params)) + '\n')
    proc.stdin.flush()


def result(i):
    while True:
        row = responses.get(timeout=20)
        if row is None:
            raise RuntimeError('DSH exited')
        if 'id' not in row:
            continue
        assert row['id'] == i and 'result' in row, str(row)[:400]
        return row['result']


def read():
    for line in proc.stdout:
        responses.put(json.loads(line))
    responses.put(None)


def exercise():
    send(1, 'initialize', protocolVersion=1, clientCapabilities={}, clientInfo=dict(name='hapi', version='1'))
    caps = result(1)['agentCapabilities']
    print('capabilities', caps.get('_meta'), flush=True)
    assert caps['_meta']['hapiDshSteer'] == 1
    send(2, 'session/new', cwd=str(project), mcpServers=[])
    session = result(2)['sessionId']
    steer = dict(sessionId=session, text='STEER_47BF', localId='row1')
    send(3, '_hapi/steer', **steer)
    assert result(3)['accepted'] is False
    send(4, 'session/prompt', sessionId=session, prompt=[dict(type='text', text='ORIGINAL_47BF')])
    assert ready.wait(15), 'model never received the first step'
    send(5, '_hapi/steer', **dict(steer, sessionId='wrong-session'))
    assert result(5)['accepted'] is False
    for i in [6, 7]:
        send(i, '_hapi/steer', **steer)
        assert result(i)['accepted'] is True
    release.set()
    assert result(4)['stopReason'] == 'end_turn'
    send(8, '_hapi/steer', **dict(steer, localId='late'))
    assert result(8)['accepted'] is False
    assert len(requests) == 2, len(requests)
    assert 'STEER_47BF' not in json.dumps(requests[0])
    assert json.dumps(requests[1]).count('STEER_47BF') == 1
    assert 'ORIGINAL_47BF' in json.dumps(requests[1])
    send(9, 'session/close', sessionId=session)
    result(9)
    print('PASS: one ACP prompt, two model steps, one native correction, no cancellation')


if __name__ == '__main__':
    with_hapi = bool(os.environ.get('HAPI_TEST_BUN'))
    ready, release = threading.Event(), threading.Event()
    responses, requests = queue.Queue(), []
    runtime = pathlib.Path(os.environ['HAPI_DSH_RUNTIME']).resolve()
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1', 0), Model) as server:
        home = pathlib.Path(tmp)
        project = home / 'project'
        project.mkdir()
        profile = home / '.dsh/profiles/acp'
        profile.mkdir(parents=True)
        (profile / 'node_modules').symlink_to(runtime / 'node_modules')
        (profile / 'package.json').write_text(json.dumps(dict(name='dsh-profile-acp', private=True,
            dependencies={}, dsh=dict(profile=dict(bundles=['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-acp-app'])))))
        (profile / 'cordis.yml').write_text('[]\n')
        (profile / 'cordis.patch.yml').write_text(f"""- id: llm-pi-ai
  config:
    providers:
      fixture:
        displayName: Fixture
        api: openai-completions
        apiKeyEnv: HAPI_MOCK_KEY
        baseURL: http://127.0.0.1:{server.server_port}/v1
        models:
          - id: mock
            name: Mock
            contextWindow: 100000
            input: [text]
- id: agent-default-model
  config:
    provider: fixture
    model: mock
- id: acp
  config:
    provider: fixture
    model: mock
""")
        overlay = home / 'steer.yml'
        overlay.write_text("""- id: acp
  disabled: true
- insert:
    - id: hapi-acp
      inject: [acpAppStartup]
      config: {provider: fixture, model: mock}
      name: """ + json.dumps(str(pathlib.Path(__file__).with_name('plugin.mjs').resolve())) + '\n')
        env = dict(HAPI_MOCK_KEY='dummy', PATH=os.environ['PATH'], HOME=tmp, DSH_HOME=str(home / '.dsh'), DSH_TELEMETRY_DISABLED='1',
                   HAPI_DSH_RUNTIME=str(runtime), DSH_PERMISSION_MODE='read-only', NO_PROXY='127.0.0.1,localhost')
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            if with_hapi:
                cli = pathlib.Path(__file__).resolve().parents[2] / 'cli'
                env.update(HAPI_DSH_ACP_CONFIG=str(overlay), HAPI_HOME=str(home / '.hapi'), TEST_PROJECT=str(project))
                subprocess.run([os.environ['HAPI_TEST_BUN'], 'scripts/test-dsh-steering.ts'],
                               cwd=cli, env=env, check=True, timeout=55)
                assert len(requests) == 2
                assert 'STEER_47BF' not in json.dumps(requests[0])
                assert json.dumps(requests[1]).count('STEER_47BF') == 1
                assert 'ORIGINAL_47BF' in json.dumps(requests[1])
                print('PASS: HAPI queue -> ACP -> DSH -> one correction on step two')
            else:
                proc = subprocess.Popen(['dsh', '--profile', 'acp', '--patch', str(overlay)], cwd=project, env=env,
                                        text=True, stdin=subprocess.PIPE, stdout=subprocess.PIPE)
                threading.Thread(target=read, daemon=True).start()
                try:
                    exercise()
                finally:
                    release.set()
                    proc.stdin.close()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.terminate()
                        proc.wait(timeout=5)
            transcript, = (home / '.dsh/sessions').rglob('session.*.jsonl.zstd')
            rows = subprocess.check_output(['zstd', '-qdc', str(transcript)]).splitlines()
            events = [json.loads(row) for row in rows]
            boundaries = [e['type'] for e in events if e['type'] in
                          ('turn/start', 'step/start', 'step/end', 'turn/end')]
            assert boundaries == ['turn/start', 'step/start', 'step/end', 'step/start', 'step/end', 'turn/end'], boundaries
            assert events[-1]['data']['reason']['kind'] == 'completed'
            assert sum('STEER_47BF' in json.dumps(e) for e in events if e['type'] == 'user/message') == 1
            print('PASS: one completed native turn, two steps, one persisted correction')
        finally:
            release.set()
            server.shutdown()
