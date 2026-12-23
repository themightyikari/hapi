"""Offline integration: real disposable Codex threads, simulated inference, no Spark."""
import argparse
import json
import os
from pathlib import Path
import secrets
import shutil
import subprocess
import tempfile
import threading
import uuid

from bridge import Bridge, MODEL


def call(name, **args):
    return dict(id='call_' + uuid.uuid4().hex, type='function',
                function=dict(name=name, arguments=json.dumps(args)))


def smoke(version, codex):
    v2 = version == 'v2'
    barrier = threading.Barrier(3, timeout=12)
    answers = {key: secrets.token_hex(10) for key in ('alpha', 'beta')}
    children = set()
    parent_calls = []
    peak = 0
    errors = []

    with tempfile.TemporaryDirectory() as directory, Bridge('http://127.0.0.1:1') as server:
        lab = Path(directory)
        server.settings_root = lab
        server.heartbeat = .4

        def simulated(data, ready):
            nonlocal peak
            ready()
            peak = max(peak, server.lanes.active)
            names = {t['function']['name'] for t in data['tools']}
            lines = [m.get('content') or '' for m in data['messages']]
            outputs = [m['content'] for m in data['messages'] if m['role'] == 'tool']
            body = '\n'.join(lines)
            try:
                if 'spawn_agent' not in names:
                    key, = [k for k in answers if 'CHILD_' + k in body]
                    assert key not in children and 'ROOT_ONLY' not in body
                    children.add(key)
                    barrier.wait()
                    msg = dict(content=answers[key])
                else:
                    assert 'ROOT_ONLY' in body and ('list_agents' in names) == v2
                    assert 'wait_agent' in names
                    parent_calls.append(len(outputs))
                    assert len(parent_calls) <= 7
                    if not outputs:
                        msg = dict(tool_calls=[call('spawn_agent', message='CHILD_' + k,
                                                   **({'task_name': k} if v2 else {})) for k in answers])
                    else:
                        assert len(outputs) >= 2
                        if len(parent_calls) == 2:
                            if v2:
                                assert all('task_name' in json.loads(x) for x in outputs[:2])
                            barrier.wait()
                        if all(value in body for value in answers.values()):
                            msg = dict(content='BOTH_COLLECTED')
                        else:
                            args = {} if v2 else {'targets': [json.loads(x)['agent_id']
                                                             for x in outputs[:2]]}
                            msg = dict(tool_calls=[call('wait_agent', timeout_ms=12000, **args)])
                return dict(model=MODEL, choices=[dict(message=msg,
                            finish_reason='tool_calls' if msg.get('tool_calls') else 'stop')])
            except Exception as exc:
                errors.append(type(exc).__name__)
                barrier.abort()
                raise

        server.health = lambda: dict(model=MODEL, status='ok', warming=False, max_batch_size=3,
                                     live=dict(waiting=0, connections=server.lanes.active))
        server.generate = simulated
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            (lab/'config.toml').write_text(f'model_provider = "deepseek1214"\nmodel = "{MODEL}"\n'
                                           + server.provider())
            env = dict(HOME=directory, CODEX_HOME=directory, PATH=os.environ['PATH'],
                       USER=os.environ.get('USER', 'test'), LANG='en_US.UTF-8')
            result = subprocess.run([codex, 'exec', '--enable' if v2 else '--disable', 'multi_agent_v2',
                                     '--skip-git-repo-check', '--sandbox', 'read-only',
                                     'ROOT_ONLY Use two subagents on independent test tasks.'],
                                    cwd=lab, env=env, capture_output=True, timeout=75)
            files = list(lab.glob('sessions/*/*/*/rollout*.jsonl'))
            records = []
            for file in files:
                with file.open() as stream:
                    records.append(json.loads(stream.readline())['payload'])
            versions = [x.get('multi_agent_version') for x in records]
            ok = result.returncode == 0 and b'BOTH_COLLECTED' in result.stdout
            print(version, 'recorded', versions, 'children', len(children), 'peak', peak,
                  'parent exchanges', parent_calls, 'collected', ok, 'errors', errors, flush=True)
            assert version in versions and ok and not errors and len(children) == 2 and peak == 3
        finally:
            server.shutdown()
            worker.join()


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--codex', default=shutil.which('codex'))
    parser.add_argument('--version', choices=('v1', 'v2', 'both'), default='both')
    args = parser.parse_args()
    if not args.codex:
        parser.error('Supply the path to Codex')
    for version in (('v1', 'v2') if args.version == 'both' else [args.version]):
        smoke(version, str(Path(args.codex).absolute()))
