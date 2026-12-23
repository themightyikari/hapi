"""Bound simultaneous inference requests, including native Codex children."""
import json
import os
import threading
import time
import uuid
from collections import deque
from contextlib import contextmanager

from reply_limits import capacity


class Lanes:
    def __init__(self):
        self.lock = threading.Lock()
        self.pending = deque()
        self.active = 0
        self.idle_connections = 0
        self.quiet_since = None
        self.sample = None

    def publish(self, root):
        if not root or not self.sample:
            return
        info = dict(self.sample, active=self.active, queued=len(self.pending))
        try:
            tmp = root / ('lanes-' + uuid.uuid4().hex + '.tmp')
            with tmp.open('x') as f:
                json.dump(info, f)
            os.replace(tmp, root / 'lanes.json')
        except OSError:
            pass  # A missing meter must never resubmit a request.

    def observe(self, health, root):
        live = health['live']
        limit = health.get('max_batch_size', 1)
        connections, waiting = live['connections'], live['waiting']
        if (any(type(x) is not int or x < 0 for x in (limit, connections, waiting))
                or not limit or type(health['warming']) is not bool):
            raise ValueError('Invalid Spark capacity')
        limit = min(3, limit)
        self.sample = dict(updated=int(time.time()*1000), limit=limit, connections=connections,
                           waiting=waiting, warming=health['warming'])
        self.publish(root)
        if not self.active:
            available, self.quiet_since = capacity(health, self.quiet_since, time.monotonic())
            self.idle_connections = connections if available else 0
            return available and connections < limit
        # Health is aggregate, with no reservation API. Count local admissions
        # even before they show up on the Spark. Keep observed idle sockets
        # charged against the budget and defer to unexpected external demand.
        reserved = self.active + self.idle_connections
        return (not health['warming'] and not waiting and connections <= reserved
                and reserved < limit)

    @contextmanager
    def request(self, root):
        ticket = object()
        with self.lock:
            self.pending.append(ticket)
            self.publish(root)
        try:
            yield ticket
        finally:
            with self.lock:
                if ticket in self.pending:
                    self.pending.remove(ticket)
                else:
                    self.active -= 1
                    if not self.active:
                        self.idle_connections = 0
                        self.quiet_since = None
                self.publish(root)

    def admit(self, ticket, read_health, root):
        # Serialize just the admission decision. Never hold this lock across
        # generation or while waiting for a queue position.
        with self.lock:
            if self.pending[0] is not ticket or not self.observe(read_health(), root):
                return False
            self.pending.popleft()
            self.active += 1
            self.publish(root)
            return True
