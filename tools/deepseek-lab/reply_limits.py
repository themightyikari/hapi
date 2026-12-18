"""Mac-local settings shared with the authenticated HAPI hub."""
import json
import os
import time
import uuid
from pathlib import Path

DEFAULT = 32768
TIMEOUTS = {8192: 900, 16384: 1200, 32768: 1800, 65536: 3600, 131072: 7200}
WAIT_SECONDS = 600


def thread_key(body):
    key = (body.get('client_metadata') or {}).get('thread_id')
    if isinstance(key, str) and key == body.get('prompt_cache_key'):
        try:
            if str(uuid.UUID(key)) == key:
                return key
        except ValueError:
            pass
    return None


def read_limit(root, key):
    if root and key:
        try:
            value = json.loads((root / 'replies' / (key + '.json')).read_text())['tokens']
        except FileNotFoundError:
            return DEFAULT
        if type(value) is not int or value not in TIMEOUTS:
            raise ValueError('Invalid reply limit')
        return value
    return DEFAULT


def publish(root, key, phase, started, tokens):
    if not root or not key:
        return
    try:
        directory = root / 'progress'
        directory.mkdir(mode=0o700, exist_ok=True)
        target = directory / (key + '.json')
        if not phase:
            target.unlink(missing_ok=True)
            return
        temp = target.with_suffix('.' + uuid.uuid4().hex)
        with temp.open('x') as handle:
            json.dump(dict(phase=phase, started=started, updated=int(time.time()*1000), tokens=tokens), handle)
        os.replace(temp, target)
    except OSError:
        # Status reporting must never turn an accepted request into a retry.
        print('Could not update bridge progress', flush=True)


def capacity(status, quiet_since, now):
    live = status['live']
    if status['warming'] or live['waiting']:
        return False, None
    if live['connections'] == 0:
        return True, None
    # Some clients retain idle connections. Require an available batch slot
    # and several consecutive samples without prefill or decode activity.
    if (0 < live['connections'] < status.get('max_batch_size', 1)
            and live.get('decode_tokens_per_second') == 0 and live.get('prefill_tokens_per_second') == 0):
        since = quiet_since if quiet_since is not None else now
        return now - since >= 12, since
    return False, None
