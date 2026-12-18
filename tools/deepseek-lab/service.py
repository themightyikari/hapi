"""Private HAPI adapter. Launch under the Mac user with an absolute path to provider.json."""
import json
import os
import re
import sys
from pathlib import Path
from bridge import Bridge, trusted_origin
from archive_context import load_bindings

if __name__ == '__main__':
    os.umask(0o077)
    path = Path(sys.argv[1])
    if path.stat().st_mode & 0o077 or path.stat().st_uid != os.getuid():
        raise SystemExit('Provider settings must be private')
    cfg = json.loads(path.read_text())
    if not re.fullmatch('[a-f0-9]{64}', cfg['secret']) or not 1024 <= cfg['port'] <= 65535:
        raise SystemExit('Invalid settings')
    try:
        origin = trusted_origin(cfg.get('origin'))
    except ValueError as exc:
        raise SystemExit(f'Invalid provider.json origin. {exc}') from None
    with Bridge(origin, cfg['port']) as server:
        server.secret = cfg['secret']
        server.archive_threads = load_bindings(path.parent)
        server.settings_root = path.parent
        server.serve_forever()
