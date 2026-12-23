"""Mac-local, immutable Codex and HAPI snapshots with bounded text retrieval."""
import hashlib
import json
import os
import re
import sqlite3
import shutil
import sys
import time
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parent
last = 0
phase = None


def check(ok, message):
    if not ok:
        raise ValueError(message)


def report(stage, done, total, records=0):
    global last, phase
    if stage != phase or time.monotonic() - last >= .6 or done == total:
        phase, last = stage, time.monotonic()
        print(json.dumps(dict(phase=stage, done=done, total=total, records=records)), flush=True)


def read_only(path):
    return sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=5)


def snapshot(home, codex, source, thread, child, namespace):
    os.umask(0o077)
    for x in (source, thread, child):
        check(str(uuid.UUID(x)) == x, 'Invalid binding')
    source_db = home/'hapi.db'
    candidates = [p for name in ('sessions', 'archived_sessions') for p in (codex/name).rglob('*'+thread+'.jsonl')]
    check(len(candidates) == 1, 'Expected one native transcript')
    raw = candidates[0]
    check(not raw.is_symlink() and raw.resolve().is_relative_to(codex.resolve()), 'Foreign transcript')
    def identity():
        s = raw.stat()
        return s.st_ino, s.st_size, s.st_mtime_ns
    identity0 = identity()
    size = identity0[1]
    with raw.open('rb') as f:
        header = json.loads(f.readline())
    check(header['type'] == 'session_meta' and header['payload']['id'] == thread, 'Native session changed')
    with read_only(source_db) as live:
        meta = live.execute('select metadata from sessions where id=? and namespace=?', (source, namespace)).fetchone()
        check(meta and json.loads(meta[0]).get('codexSessionId') == thread, 'HAPI session changed')
    base = home/'deepseek-archives'
    base.mkdir(mode=0o700, exist_ok=True)
    check(not base.is_symlink(), 'Unexpected archive path')
    folder = base/(child+'.partial')
    folder.mkdir(mode=0o700)
    try:
        _populate(folder, raw, identity, identity0, source_db, source, namespace, thread, child, size)
        folder.rename(base/child)
    finally:
        # Only this call's newly created, unpublished directory is disposable.
        if folder.exists():
            shutil.rmtree(folder)


def _populate(folder, raw, identity, identity0, source_db, source, namespace, thread, child, size):
    import zstandard
    frozen = folder/'rollout.jsonl'
    digest = hashlib.sha256()
    with raw.open('rb') as f, frozen.open('xb') as out:
        report('snapshot', 0, size)
        while chunk := f.read(4*1024*1024):
            out.write(chunk)
            digest.update(chunk)
            report('snapshot', out.tell(), size)
        out.flush()
        os.fsync(out.fileno())
    check(identity0 == identity() and frozen.stat().st_size == size, 'Native history changed while copying')
    db = sqlite3.connect(folder/'archive.db', uri=True)
    db.execute('pragma temp_store=memory')
    db.execute('attach database ? as live', (source_db.resolve().as_uri()+'?mode=ro',))
    db.execute('begin')
    db.execute('create table original_session as select * from live.sessions where id=? and namespace=?', (source, namespace))
    check(json.loads(db.execute('select metadata from original_session').fetchone()[0])['codexSessionId'] == thread, 'Source moved')
    db.execute('create table messages as select * from live.messages where session_id=?', (source,))
    db.execute('create unique index message_ids on messages(id)')
    count, maxseq = db.execute('select count(*),max(seq) from messages').fetchone()
    check(count and count == db.execute('select count(*) from live.messages where session_id=?', (source,)).fetchone()[0], 'HAPI count changed')
    cols = [r[1] for r in db.execute('pragma main.table_info(messages)')]
    check(all(re.fullmatch(r'\w+', c) for c in cols), 'Unknown HAPI column')
    equal = ' and '.join('a.'+c+' is b.'+c for c in cols)
    check(not db.execute('select 1 from messages a left join live.messages b on b.id=a.id where not ('+equal+') limit 1').fetchone(), 'HAPI verification failed')
    db.commit()
    db.execute('detach database live')
    db.execute('create table docs(id integer primary key,origin text,ref integer,role text,body text)')
    db.execute('create virtual table words using fts5(body,content="docs",content_rowid="id")')
    records = 0
    def add(origin, ref, role, value):
        nonlocal records
        if not value:
            return
        if not isinstance(value, str):
            value = json.dumps(value, ensure_ascii=False)
        value = re.sub(r'data:[^;\s]{1,100};base64,[a-zA-Z0-9+/=]+', '[media retained in snapshot]', value)
        value = value.encode('utf8','replace').decode()
        if not value.strip():
            return
        # Keep long tool outputs addressable and out of oversized FTS tokens.
        for start in range(0, len(value), 65536):
            body = value[start:start+65536]
            records += 1
            db.execute('insert into docs values(?,?,?,?,?)', (records, origin, ref, role, body))
            db.execute('insert into words(rowid,body) values(?,?)', (records, body))
    verify = hashlib.sha256()
    compacted = aborted = lines = 0
    with frozen.open('rb') as f:
        for lines, line in enumerate(f, 1):
            verify.update(line)
            row = json.loads(line)
            p = row.get('payload') or {}
            k, t = row['type'], p.get('type')
            if k == 'compacted':
                compacted += 1
                add('native', lines, 'recap', p.get('message'))
            elif k == 'event_msg' and t == 'turn_aborted':
                aborted += 1
            elif k == 'response_item':
                if t == 'message' and p.get('role') in ('user', 'assistant'):
                    text = '\n'.join(part.get('text', '') for part in p.get('content', []) if isinstance(part, dict))
                    if not text.startswith(('# AGENTS.md instructions', '<environment_context>', '<permissions instructions>')):
                        add('native', lines, p['role'], text)
                elif t in ('function_call', 'custom_tool_call'):
                    add('native', lines, 'call', p.get('arguments') or p.get('input'))
                elif t in ('function_call_output', 'custom_tool_call_output'):
                    add('native', lines, 'result', p.get('output'))
            report('indexing', f.tell(), size, records)
    check(verify.digest() == digest.digest(), 'Native hash mismatch')
    decoder = zstandard.ZstdDecompressor()
    for n, (seq, content) in enumerate(db.execute('select seq,content from messages order by seq'), 1):
        if isinstance(content, bytes):
            content = decoder.decompress(content, max_output_size=128*1024*1024)
        msg = json.loads(content)
        part = msg.get('content')
        if isinstance(part, dict):
            data = part.get('data')
            if msg.get('role') == 'user':
                add('hapi', seq, 'user', part.get('text'))
            elif isinstance(data, dict):
                kind = data.get('type')
                if kind in ('message', 'agent_message'):
                    add('hapi', seq, 'assistant', data.get('message') or data.get('text'))
                elif kind in ('tool-call', 'tool-call-result'):
                    add('hapi', seq, 'call' if kind == 'tool-call' else 'result', data.get('input') or data.get('output') or data.get('result'))
        report('catalog', n, count, records)
    db.commit()
    report('integrity', 0, 3, records)
    check(db.execute('pragma quick_check').fetchone()[0] == 'ok', 'Archive integrity error')
    report('integrity', 1, 3, records)
    db.execute("insert into words(words,rank) values('integrity-check',1)")
    db.commit()
    report('integrity', 2, 3, records)
    check(records > 0 and db.execute('select count(*) from docs').fetchone()[0] == records, 'Search index incomplete')
    stats = dict(source=source, thread=thread, child=child, bytes=size, sha256=digest.hexdigest(),
                 native_lines=lines, compacted=compacted, interrupted=aborted, hapi_rows=count, searchable=records,
                 visible_chars=db.execute('select sum(length(body)) from docs where origin="native" and role in ("user","assistant")').fetchone()[0])
    recent = list(db.execute("select id,role,substr(body,1,5000) from docs where origin='native' and role in ('user','assistant') order by id desc limit 18"))
    db.close()
    check(identity() == identity0, 'Native history changed. Retry once idle.')
    with read_only(source_db) as live:
        check(live.execute('select count(*),max(seq) from messages where session_id=?', (source,)).fetchone() == (count,maxseq), 'New messages arrived during snapshot')
    (folder/'manifest.json').write_text(json.dumps(stats, indent=2))
    (folder/'recent.json').write_text(json.dumps(list(reversed(recent)), ensure_ascii=False))
    (folder/'history.py').write_bytes(Path(__file__).read_bytes())
    for file in folder.iterdir():
        file.chmod(0o400)
    report('integrity', 3, 3, records)


def lookup(args):
    db = read_only(ROOT/'archive.db')
    if not args or args[0] == 'stats':
        print((ROOT/'manifest.json').read_text())
    elif args[0] == 'read':
        row = db.execute('select id,origin,ref,role,body from docs where id=?', (int(args[1]),)).fetchone()
        check(row, 'No such record')
        start = max(0, int(args[2])) if len(args)>2 else 0
        print(json.dumps([*row[:4], start, len(row[4]), row[4][start:start+10000]], ensure_ascii=False))
    else:
        if args[0] == 'search':
            terms = re.findall(r'\w+', ' '.join(args[1:]))[:12]
            check(terms, 'Supply search words')
            query = ' AND '.join('"'+word+'"' for word in terms)
            hits = db.execute("""select d.id,d.origin,d.ref,d.role,snippet(words,0,'[',']','...',35)
                from words join docs d on d.id=words.rowid where words match ? order by rank limit 12""", (query,))
        elif args[0] == 'around':
            hits = db.execute('select id,origin,ref,role,substr(body,1,800) from docs where id between ? and ? order by id',
                              (int(args[1])-5, int(args[1])+5))
        else:
            raise SystemExit('Use stats, search WORDS, around ID, or read ID [offset]')
        for hit in hits:
            print(json.dumps([*hit[:4],hit[4][:800]], ensure_ascii=False))


if __name__ == '__main__':
    if sys.argv[1:2] == ['build'] and Path(__file__).name == 'archive.py':
        snapshot(Path(sys.argv[2]), Path(sys.argv[3]), *sys.argv[4:])
    else:
        lookup(sys.argv[1:])
