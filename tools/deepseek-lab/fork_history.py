"""Bounded, read-only text lookup for registered Codex forks after the snapshot."""
import json
import re
import sys
from pathlib import Path
from uuid import UUID


def records(path, thread):
    with path.open('rb') as f:
        head = json.loads(f.readline())
        if head.get('type') != 'session_meta' or head['payload']['id'] != thread:
            raise ValueError('Incorrect thread')
        for line, raw in enumerate(f, 2):
            if not raw.endswith(b'\n'):
                break  # A turn may still be appending this record.
            r = json.loads(raw)
            if r.get('type') != 'response_item':
                continue
            p = r['payload']
            kind = p.get('type')
            if kind == 'message' and p.get('role') in ('user', 'assistant'):
                kind, value = p['role'], p.get('content')
            elif kind in ('function_call', 'custom_tool_call'):
                value = p.get('arguments') or p.get('input')
            elif kind in ('function_call_output', 'custom_tool_call_output'):
                value = p.get('output')
            else:
                continue
            if isinstance(value, list):
                value = '\n'.join(part.get('text', '') for part in value if isinstance(part, dict)
                                  and part.get('type') in ('text', 'input_text', 'output_text'))
            if isinstance(value, str) and value.strip():
                text = re.sub(r'data:[^;\s]{1,100};base64,[a-zA-Z0-9+/=]+', '[media]', value)
                yield line, kind, text


def lookup(path, thread, args):
    if len(args) < 2 or args[0] not in ('search', 'read'):
        raise ValueError('Use search WORDS or read LINE [OFFSET]')
    if args[0] == 'read':
        target = int(args[1])
        start = max(0, int(args[2])) if len(args) > 2 else 0
        for line, kind, text in records(path, thread):
            if line == target:
                return [[line, kind, start, len(text), text[start:start+8000]]]
        return []
    words = re.findall(r'\w+', ' '.join(args[1:]).casefold())[:12]
    if not words:
        raise ValueError('Provide search words')
    hits = []
    for line, kind, text in records(path, thread):
        lower = text.casefold()
        if all(w in lower for w in words):
            pos = max(0, lower.index(words[0]) - 120)
            hits.append([line, kind, pos, len(text), text[pos:pos+400]])
            hits = hits[-12:]
    return hits[::-1]


if __name__ == '__main__':
    key = str(UUID(sys.argv[1]))
    if key not in json.loads(Path(__file__).with_name('archive_threads.json').read_text()):
        raise SystemExit('Unregistered fork')
    root = (Path.home()/'.codex/sessions').resolve()
    paths = [p for p in root.rglob('*' + key + '.jsonl') if p.resolve() == p]
    if len(paths) != 1:
        raise SystemExit('Expected one local fork transcript')
    for hit in lookup(paths[0], key, sys.argv[2:]):
        print(json.dumps(hit))
