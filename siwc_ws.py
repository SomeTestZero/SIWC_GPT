"""Optional, one-client / one-upstream Responses WebSocket transport.

No listener of its own. Authentication and session routing belong to the gateway.
Only the client keeps a replayable transcript. A socket never migrates accounts.
"""
import base64
import hashlib
import io
import json
import secrets
import select
import socket
import ssl
import threading
import time
from urllib.parse import urlsplit

import h11
from wsproto import ConnectionType, WSConnection
from wsproto import events as ws
from wsproto.utilities import ProtocolError


MODEL = 'gpt-6.3-astra'
LIMIT = 128 * 1024 * 1024
UPLOAD_BASE = 120
UPLOAD_RATE = 16 * 1024  # bytes received per extra second, not a client-declared size
UPLOAD_LIMIT = 15 * 60
UPLOAD_IDLE = 30
UPLOAD_PROGRESS = 'siwc.ws.upload'
PROGRESS_INTERVAL = 1
DETACH_GRACE = 45
UPSTREAM_INTERRUPTED = 'siwc.ws.interrupted'
IDLE = 240
MAX_AGE = 40 * 60
SLOTS = threading.BoundedSemaphore(12)
TERMINAL = {'response.completed', 'response.done', 'response.failed', 'response.incomplete', 'error'}


class Refused(Exception):
    """HTTP rejection during upgrade, before sending any inference payload."""

    def __init__(self, status, retry_after=None):
        super().__init__(status)
        self.status = status
        self.retry_after = retry_after


class Closed(Exception):
    def __init__(self, code=None):
        self.code = code
        self.clean = code in (1000, 1001, 1005)


def encode(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(',', ':'))


class Socket:
    def __init__(self, sock, side, limit=LIMIT):
        self.sock = sock
        self.proto = WSConnection(side)
        self.limit = limit
        self.buffer = io.StringIO()
        self.size = self.message_size = 0
        self.sock.settimeout(20)
        self.sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

    def send(self, event):
        self.sock.sendall(self.proto.send(event))

    def send_json(self, data):
        self.send(ws.TextMessage(data=encode(data)))

    def receive(self):
        data = self.sock.recv(64 * 1024)
        if not data:
            raise Closed()
        self.proto.receive_data(data)
        for event in self.proto.events():
            if isinstance(event, ws.Ping):
                self.send(event.response())
            elif isinstance(event, ws.Pong):
                continue
            elif isinstance(event, ws.CloseConnection):
                raise Closed(event.code)
            elif isinstance(event, ws.TextMessage):
                self.size += len(event.data.encode('utf-8'))
                if self.size > self.limit:
                    raise OverflowError('message size')
                self.buffer.write(event.data)
                if event.message_finished:
                    raw = self.buffer.getvalue()
                    self.buffer = io.StringIO()
                    self.message_size = self.size
                    self.size = 0
                    obj = json.loads(raw)
                    if not isinstance(obj, dict) or not isinstance(obj.get('type'), str):
                        raise ValueError('invalid event')
                    yield obj
            else:
                raise ValueError('text frames required')

    def close(self, code=1000):
        try:
            self.sock.settimeout(0.3)
            self.send(ws.CloseConnection(code=code))
        except (ProtocolError, OSError):
            pass
        finally:
            self.sock.close()


def connect(base, headers, timeout=8):
    """Only called with server-owned API bases and a fresh allowlist of auth headers."""
    url = urlsplit(base.rstrip('/') + '/responses')
    if url.scheme != 'https' or not url.hostname or url.username or url.password or url.query or url.fragment:
        raise ValueError('invalid upstream')
    context = ssl.create_default_context()
    raw = socket.create_connection((url.hostname, url.port or 443), timeout=timeout)
    try:
        sock = context.wrap_socket(raw, server_hostname=url.hostname)
    except BaseException:
        raw.close()
        raise
    try:
        peer = Socket(sock, ConnectionType.CLIENT)
        sock.settimeout(timeout)
        fields = [(k.encode('ascii'), v.encode('ascii')) for k, v in headers.items()]
        fields.append((b'OpenAI-Beta', b'responses_websockets=2026-02-06'))
        peer.send(ws.Request(host=url.netloc, target=url.path, extra_headers=fields))
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            sock.settimeout(max(0.1, deadline - time.monotonic()))
            chunk = sock.recv(16384)
            if not chunk:
                raise Closed()
            peer.proto.receive_data(chunk)
            for event in peer.proto.events():
                if isinstance(event, ws.RejectConnection):
                    retry = next((v.decode('ascii', 'ignore') for k, v in event.headers
                                  if k.lower() == b'retry-after'), None)
                    raise Refused(event.status_code, retry)  # never follow redirects
                if isinstance(event, ws.AcceptConnection):
                    sock.settimeout(20)
                    return peer
        raise TimeoutError()
    except BaseException:
        sock.close()
        raise


def stable_metadata(metadata):
    # Codex rotates the turn IDs on user turns, the turn telemetry on compaction
    # and the clock on *every* send. Keep session/thread identity and unknown keys.
    stable = metadata.copy()
    for name in ('turn_id', 'root_turn_id', 'parent_turn_id',
                 'ws_request_header_traceparent', 'ws_request_header_tracestate'):
        if isinstance(stable.get(name), str):
            del stable[name]
    clock = 'x-codex-ws-stream-request-start-ms'
    stamp = stable.get(clock)
    if ((isinstance(stamp, str) and stamp.isascii() and stamp.isdecimal())
            or (type(stamp) is int and stamp >= 0)):
        del stable[clock]
    # This header is itself a JSON string. Only its per-turn fields vary;
    # the authoritative model and reasoning settings are top-level create fields.
    name = 'x-codex-turn-metadata'
    if isinstance(stable.get(name), str):
        try:
            details = json.loads(stable[name])
        except (ValueError, RecursionError):
            return stable  # opaque metadata must match verbatim
        if isinstance(details, dict):
            for key in ('turn_id', 'root_turn_id', 'parent_turn_id', 'turn_trigger', 'turn_started_at_unix_ms',
                        'request_kind', 'compaction', 'model', 'reasoning_effort'):
                details.pop(key, None)
            stable[name] = json.dumps(details, sort_keys=True, allow_nan=False, separators=(',', ':'))
    return stable


def continuation_digest(body):
    # Only the comparison uses this projection. Forward the actual metadata, array
    # order and generate:false unchanged. A warmup doesn't pin generate:false.
    options = {k: v for k, v in body.items()
               if k not in ('input', 'previous_response_id', 'max_output_tokens', 'generate', 'stream_options')}
    if isinstance(options.get('client_metadata'), dict):
        metadata = stable_metadata(options.pop('client_metadata'))
        if metadata:
            options['client_metadata'] = metadata
    canonical = json.dumps(options, sort_keys=True, ensure_ascii=False, allow_nan=False, separators=(',', ':'))
    return hashlib.sha256(canonical.encode('utf-8')).digest()


def validate_create(body, previous, config):
    # Codex can prewarm a fresh socket, then reference the returned response ID.
    # Never drop generate:false or turn an empty warmup into a generation.
    if 'generate' in body:
        if (body['generate'] is not False or body.get('input') != [] or 'previous_response_id' in body
                or previous is not None or config is not None):
            raise ValueError('invalid warmup')
    elif not isinstance(body.get('input'), list) or not body['input']:
        raise ValueError('missing input')
    if (body.get('type') != 'response.create' or body.get('model') != MODEL
            or body.get('store', False) is not False or body.get('background', False) is not False
            or any(k in body for k in ('conversation', 'stream_id', 'reasoning_effort'))):
        raise ValueError('unsupported create')
    key = body.get('prompt_cache_key')
    if not isinstance(key, str) or not key.strip() or len(key) > 64:
        raise ValueError('missing session')
    body.pop('background', None)
    body.pop('stream', None)
    body['store'] = False
    digest = continuation_digest(body)
    if 'previous_response_id' in body:
        if not previous or previous != body['previous_response_id'] or config != digest:
            raise ValueError('invalid continuation')
    return digest


def authorized(gw, account, session, credential):
    # Caller holds gw.LOCK across validation and the reservation for this create.
    return (gw.available(account, gw.now(), MODEL) and account.get('expires_at', 0) > gw.now() + 5
            and any(a is account for a in gw.STATE['accounts']) and gw.ROUTES.same_binding(session)
            and session.account_id == account['id'] and credential == identity(account))


def identity(account):
    token = account['tokens'].get('access_token') or ''
    return account.get('account_id'), hashlib.sha256(token.encode()).digest()


def error_info(event):
    error = event.get('error') or (event.get('response') or {}).get('error') or event
    error = error if isinstance(error, dict) else {}
    limits = ('rate_limit_exceeded', 'rate_limit_error', 'usage_limit_reached', 'usage_limit_exceeded',
              'usage_limit')
    limited = (event.get('status') == 429 or event.get('status_code') == 429
               or error.get('code') in limits or error.get('type') in limits)
    return error, limited


def error_frame(code, message, status_code=400):
    # Codex reads a wrapped HTTP error, Pi also uses the top-level fields.
    return {'type': 'error', 'code': code, 'message': message, 'status_code': status_code,
            'error': {'code': code, 'message': message}}


def client_error(event, *, before_response=True):
    # Codex can send an HTTP status and upstream headers inside a WS error frame.
    # Never relay headers, opaque provider text or credentials to the client.
    error, limited = error_info(event)
    code = error.get('code')
    if limited:
        # Codex doesn't honor Pi's retryable:false. Don't invite a new create after output.
        return error_frame('siwc_ws_busy', '上游限制了本轮请求，未自动重发。', 429 if before_response else 400)
    if code == 'context_length_exceeded':
        return error_frame(code, code)
    # These nested codes cause the CLI to reconnect and retry a full request.
    if before_response and code in ('previous_response_not_found', 'websocket_connection_limit_reached'):
        return error_frame(code, code)
    return error_frame('siwc_ws_rejected', 'Upstream declined WebSocket request.')


def reject(client, gw, account, session, event, *, before_response):
    message = client_error(event, before_response=before_response)
    if message['code'] == 'siwc_ws_busy':
        # Reserve before Pi's backoff (which may outlast a short Retry-After).
        # Only the latest owner may move the pin. Never forward a delta elsewhere.
        message['retryable'] = False
        with gw.LOCK:
            if before_response and gw.ROUTES.owns(session) and session.account_id == account['id']:
                others = [a for a in gw.STATE['accounts'] if a is not account]
                message['retryable'] = bool(gw.ROUTES.order(session, others, MODEL))
                if not message['retryable']:
                    message['message'] = message['error']['message'] = '当前通道没有其他可用账号，请等待额度恢复。'
    client.send_json(message)


def record(gw, account, session, event, delta=False, tier=None, warmup=False):
    response = event.get('response') or {}
    failed = event['type'] in ('error', 'response.failed') or response.get('status') == 'failed'
    if failed:
        error, limited = error_info(event)
        if limited:
            retry = gw.event_retry_after(error) or gw.event_retry_after(event)
            gw.note_limit(account, error, 'WS rate or quota limit', 'ws', retry, limit_id=event.get('limit_id'))
        else:
            # A schema or protocol error must not move an otherwise healthy binding.
            cool = gw.quota_cooldown(str(error.get('code') or ''))
            gw.note_failure(account, cool, 'WS quota error', move_route=False)
    else:
        path = 'ws_warmup' if warmup else 'ws_delta' if delta else 'ws_full'
        gw.note_success(account, session, MODEL, path, response, tier)
    return not failed


# Opt-in, process-local downstream recovery. Only sanitized outbound frames are
# retained; no create, prompt, upstream connection or account lives in this map.
# A lookup is read-only: missing/expired state is NEVER proof of non-submission.
class Recovery:
    changed = threading.Condition()
    entries = {}
    TTL = 60
    MAX_ENTRIES = 24
    MAX_BYTES = 4 * 1024 * 1024
    MAX_FRAMES = 8192

    @staticmethod
    def scope(headers):
        sid = headers.get('session-id')
        if not sid or not sid.strip():
            raise ValueError('recovery requires session-id')
        return hashlib.sha256(encode([headers.get('Authorization'), sid,
                                      headers.get('X-SIWC-Upstream')]).encode()).digest()

    def __init__(self, headers):
        self.scope_key = self.scope(headers)
        self.id = secrets.token_hex(24)
        self.frames = []
        self.size = 0
        self.done = self.submitted = self.cancelled = False
        self.readers = 0
        self.expiry = None
        with self.changed:
            if len(self.entries) >= self.MAX_ENTRIES:
                # There are fewer relay slots than entries. Only evict a finished turn.
                old = next(t for t in self.entries.values() if t.done)
                old.discard()
            self.entries[self.id] = self

    def discard(self):
        with self.changed:
            self.entries.pop(self.id, None)
            if self.expiry:
                self.expiry.cancel()
            self.frames = None
            self.done = True
            self.changed.notify_all()

    def append(self, kind, text):
        if self.done:
            return
        if len(text) > self.MAX_BYTES - self.size or len(self.frames) >= self.MAX_FRAMES:
            self.discard()  # The original live stream can still finish normally.
            return
        data = text.encode()
        self.size += len(data)
        if self.size > self.MAX_BYTES:
            self.discard()
            return
        with self.changed:
            self.frames.append(data)
            if kind in TERMINAL or kind.startswith('siwc.'):
                self.done = True
                self.expiry = threading.Timer(self.TTL, self.discard)
                self.expiry.daemon = True
                self.expiry.start()
            self.changed.notify_all()

    @classmethod
    def resume(cls, client, headers, body):
        key, offset = body.get('id'), body.get('offset')
        scope = cls.scope(headers)
        with cls.changed:
            ticket = cls.entries.get(key) if isinstance(key, str) else None
            if (not ticket or scope != ticket.scope_key or type(offset) is not int
                    or not 0 <= offset <= len(ticket.frames)):
                ticket = None
            else:
                ticket.readers += 1
        if not ticket:
            client.send_json({'type': 'siwc.ws.unknown'})
            return
        try:
            while True:
                with cls.changed:
                    if ticket.frames is None:
                        break
                    if offset < len(ticket.frames):
                        data = ticket.frames[offset]
                        offset += 1
                    elif ticket.done:
                        return
                    else:
                        cls.changed.wait(0.5)
                        data = None
                # Never block a producer or another session on a subscriber's I/O.
                if data is not None:
                    client.send(ws.TextMessage(data=data.decode()))
                elif select.select([client.sock], [], [], 0)[0]:
                    for _ in client.receive():
                        raise ValueError('resume is read only')
            client.send_json({'type': 'siwc.ws.unknown'})
        except Closed as exc:
            if exc.clean:
                with cls.changed:
                    ticket.cancelled = ticket.readers == 1
            raise
        finally:
            with cls.changed:
                ticket.readers -= 1


class Downstream:
    """The original relay remains the only owner of the upstream socket."""
    def __init__(self, client):
        self.client = client
        self.ticket = None
        self.detached = None
        self.upstream_lost = False

    def upstream_events(self, upstream):
        # Scope this to recv: a downstream write failure or Esc is NOT evidence
        # of a lost upstream. Protocol/validation errors must also fail closed.
        try:
            yield from upstream.receive()
        except Closed as exc:
            # EOF, ordinary close without a terminal event, or service restart.
            # Never treat policy, protocol or application close codes as loss.
            self.upstream_lost = exc.code in (None, 1000, 1001, 1005, 1006, 1012)
            raise
        except (ConnectionError, TimeoutError, ssl.SSLEOFError):
            self.upstream_lost = True
            raise

    def send_json(self, message):
        text = encode(message)
        if self.ticket:
            self.ticket.append(message['type'], text)
        if self.detached is None:
            try:
                self.client.send(ws.TextMessage(data=text))
            except OSError:
                self.disconnect()

    def disconnect(self):
        t = self.ticket
        if not t or t.done or t.frames is None or not t.submitted:
            raise Closed()
        self.detached = time.monotonic()

    def receive(self):
        try:
            yield from self.client.receive()
        except (OSError, Closed) as exc:
            if isinstance(exc, Closed) and exc.clean:
                raise  # explicit close (including Esc) cancels, unlike lost TCP
            self.disconnect()


def open_socket(gw, account, session):
    base = gw.CODEX_API if account['type'] == 'codex' else gw.API_BASE
    for attempt in (1, 2):
        with gw.LOCK:
            credential = identity(account)
            if not authorized(gw, account, session, credential):
                raise Closed()
            auth = gw.upstream_headers(account)
        try:
            return connect(base, auth), credential
        except Refused as exc:
            gw.log.info('WS handshake refused status=%d attempt=%d', exc.status, attempt)
            # Only renew the same account, once. A 403 is not an expired token.
            if exc.status != 401 or attempt != 1:
                raise
            with gw.LOCK:
                if not gw.ROUTES.owns(session) or session.account_id != account['id']:
                    raise
            if not gw.refresh_account(account, force=True, stale_token=auth['Authorization'][7:]):
                raise


def upload_limit(start, size):
    """Absolute cutoff; only bytes received for this message earn more time."""
    return start + min(UPLOAD_LIMIT, UPLOAD_BASE + size / UPLOAD_RATE)


def relay(client, gw, headers):
    """One outstanding create per upstream; legacy clients never retain a stream."""
    upstream = account = session = previous = config = credential = None
    downstream = Downstream(client)
    busy = warmup = False
    active_id = interrupt_id = None
    started = upload_start = time.monotonic()
    progress_at = None
    upstream_timeout = False
    deadline = min(upload_limit(started, 0), started + UPLOAD_IDLE, started + MAX_AGE)
    stage = 'upload'
    try:
        while True:
            readers = [] if downstream.detached else [client.sock]
            if upstream:
                readers.append(upstream.sock)
            remaining = deadline - time.monotonic()
            if downstream.detached:
                t = downstream.ticket
                if not busy or t.frames is None or t.cancelled:
                    return
                if not t.readers:
                    remaining = min(remaining, downstream.detached + DETACH_GRACE - time.monotonic())
            if remaining <= 0:
                if not busy and (stage == 'upload' or client.size):
                    now = time.monotonic()
                    cause = ('age' if now >= started + MAX_AGE else
                             'limit' if now >= upload_limit(upload_start, client.size) else 'idle')
                    gw.log.info('WS timeout stage=upload bytes=%d cause=%s', client.size, cause)
                    downstream.send_json({'type': 'siwc.ws.unavailable', 'reason': 'upload_timeout',
                                          'cause': cause, 'bytes': client.size})
                elif busy:
                    # Expiry of the client's detach grace is not an upstream timeout.
                    upstream_timeout = downstream.upstream_lost = time.monotonic() >= deadline
                    gw.log.info('WS timeout stage=%s', stage)
                return
            if upstream and isinstance(upstream.sock, ssl.SSLSocket) and upstream.sock.pending():
                ready = [upstream.sock]
            else:
                # A resumed reader can arrive or leave while the producer is waiting.
                wait = min(remaining, 1) if downstream.detached else remaining
                ready, _, _ = select.select(readers, [], [], wait)
            for sock in ready:
                if sock is client.sock:
                    before = client.size
                    for body in downstream.receive():
                        if body['type'] == 'response.interrupt':
                            # Only the original client may interrupt its own active response.
                            # Never synthesize an ack or interpret a cancellation as a new create.
                            if (not busy or not active_id or interrupt_id or downstream.ticket or
                                    body != {'type': 'response.interrupt', 'response_id': active_id,
                                             'mode': 'discard_partial_items'}):
                                raise ValueError('invalid interrupt')
                            interrupt_id, active_id = active_id, None
                            upstream.send_json(body)
                            continue
                        if busy or interrupt_id:
                            raise ValueError('one in-flight request only')
                        if body['type'] == 'siwc.ws.resume':
                            if session or downstream.ticket:
                                raise ValueError('resume requires a new connection')
                            Recovery.resume(client, headers, body)
                            return
                        if body['type'] == 'siwc.ws.prepare':
                            if downstream.ticket:
                                if not downstream.ticket.done:
                                    raise ValueError('already prepared')
                                downstream.ticket.discard()
                            downstream.ticket = Recovery(headers)
                            stage = 'upload'
                            upload_start = time.monotonic()
                            deadline = min(started + MAX_AGE, upload_start + UPLOAD_IDLE, upload_limit(upload_start, 0))
                            ready_msg = {'type': 'siwc.ws.ready', 'id': downstream.ticket.id}
                            if body.get('upload_progress') is True:
                                progress_at = upload_start
                                ready_msg['upload_progress'] = True
                            client.send_json(ready_msg)
                            continue
                        if downstream.ticket and downstream.ticket.submitted:
                            raise ValueError('prepare each create')
                        stage = 'validate'
                        config = validate_create(body, previous, config)
                        if progress_at is not None:
                            # Transport receipts are not inference events. Never cache them
                            # in Recovery, advance a subscriber's offset or send them upstream.
                            client.send_json({'type': UPLOAD_PROGRESS, 'bytes': client.message_size, 'complete': True})
                            progress_at = None
                        route = gw.session_route(body, headers)
                        if session is None:
                            session = route
                            accounts = gw.account_order(session, MODEL)
                            if not accounts:
                                downstream.send_json(error_frame('siwc_ws_unavailable',
                                                                 '当前通道没有可用账号，请检查账号状态或等待额度恢复。', 503))
                                return
                            account = accounts[0]
                            stage = 'handshake'
                            if not gw.ensure_fresh(account):
                                downstream.send_json({'type': 'siwc.ws.unavailable'})
                                return
                            try:
                                upstream, credential = open_socket(gw, account, session)
                            except (OSError, Refused, Closed, ProtocolError) as exc:
                                if isinstance(exc, Refused) and exc.status == 429:
                                    gw.set_cooldown(account, gw.limit_delay(exc.retry_after), 'WS handshake limit',
                                                    reason='rate_limit')
                                    reject(downstream, gw, account, session, {'status_code': 429}, before_response=True)
                                elif isinstance(exc, Refused) and exc.status in (401, 403):
                                    downstream.send_json(error_frame('siwc_ws_auth',
                                        f'上游 WS 握手被拒绝（{exc.status}），请检查登录或权限。', exc.status))
                                else:
                                    gw.log.info('WS handshake unavailable: %s', type(exc).__name__)
                                    downstream.send_json({'type': 'siwc.ws.unavailable'})
                                return
                        if route.key != session.key:
                            raise ValueError('changed session')
                        # Count each create, including deltas, not the lifetime of the socket.
                        with gw.LOCK:
                            if time.monotonic() - started < MAX_AGE and authorized(gw, account, session, credential):
                                routes = gw.ROUTES
                                routes.track(session, account['id'], 1)
                                busy = True
                        if not busy:
                            downstream.send_json({'type': 'siwc.ws.unavailable'})
                            return
                        started_response = False
                        active_id = None
                        # The first create after an empty warmup still uploads the entire prompt.
                        delta = 'previous_response_id' in body and not warmup
                        warmup = body.get('generate') is False
                        tier = body.get('service_tier')
                        previous = None
                        # Mark BEFORE writing. Even an exception in sendall can mean execution.
                        stage = 'submitted'
                        if downstream.ticket:
                            downstream.ticket.submitted = True
                        upstream.send_json(body)
                        deadline = time.monotonic() + gw.UPSTREAM_TIMEOUT
                        with gw.LOCK:
                            account['requests'] = account.get('requests', 0) + 1
                        del body
                    if not busy and client.size > before:
                        # Only progress on a text message extends the idle deadline, never pings.
                        tick = time.monotonic()
                        if stage == 'idle':
                            stage, upload_start = 'upload', tick
                        deadline = min(upload_limit(upload_start, client.size), tick + UPLOAD_IDLE, started + MAX_AGE)
                        if progress_at is not None and tick - progress_at >= PROGRESS_INTERVAL:
                            client.send_json({'type': UPLOAD_PROGRESS, 'bytes': client.size, 'complete': False})
                            progress_at = tick
                else:
                    for event in downstream.upstream_events(upstream):
                        kind = event['type']
                        if kind in ('rate_limits.updated', 'codex.rate_limits'):
                            # Only an explicit account-wide exhausted window, not a
                            # single token bucket or a feature-specific limit.
                            limits = event.get('rate_limits')
                            if (kind == 'codex.rate_limits' and account['type'] == 'codex'
                                    and event.get('limit_id') in (None, 'codex') and isinstance(limits, dict)
                                    and limits.get('limit_id') in (None, 'codex')
                                    and (limits.get('limit_reached') is True or limits.get('allowed') is False)):
                                with gw.LOCK:
                                    stamp = gw.now()
                                    until = gw.window_limit_until(limits, stamp + gw.QUOTA_EVERY)
                                    if until > stamp:
                                        gw.hold_quota(account, stamp, until, 'ws_window')
                                        gw.save_state()
                            continue
                        if kind in ('response.interrupt.accepted', 'response.interrupt.failed'):
                            # A terminal can arrive before the ack; do not count either twice.
                            if not interrupt_id or event.get('response_id') != interrupt_id:
                                raise ValueError('unexpected interrupt acknowledgement')
                            downstream.send_json({'type': kind, 'response_id': interrupt_id})
                            interrupt_id = None
                            if kind == 'response.interrupt.failed':
                                return
                            continue
                        if not busy:
                            raise ValueError('unsolicited upstream event')
                        if kind.startswith('siwc.'):
                            raise ValueError('reserved event')
                        deadline = time.monotonic() + gw.UPSTREAM_TIMEOUT
                        if kind not in TERMINAL:
                            if kind == 'response.created':
                                rid = (event.get('response') or {}).get('id')
                                if isinstance(rid, str) and rid and not interrupt_id:
                                    active_id = rid
                            started_response = True
                            stage = 'streaming'
                            downstream.send_json(event)
                            continue
                        response = event.get('response') or {}
                        if not isinstance(response, dict) or (kind in ('response.completed', 'response.done') and
                                (not response.get('id') or response.get('status') not in ('completed', 'incomplete', 'failed'))):
                            raise ValueError('invalid terminal')
                        if kind in ('response.done', 'response.completed'):
                            event['type'] = {'failed': 'response.failed', 'incomplete': 'response.incomplete'}.get(
                                response.get('status'), 'response.completed')
                        success = record(gw, account, session, event, delta, tier, warmup)
                        if success and response.get('status') == 'completed' and isinstance(response.get('id'), str):
                            previous = response['id']
                        gw.log.info('WS responses model=%s acct=%s delta=%s warmup=%s terminal=%s',
                                    MODEL, account['id'], delta, warmup, kind)
                        with gw.LOCK:
                            routes.track(session, account['id'], -1)
                            busy = False
                        deadline = min(time.monotonic() + IDLE, started + MAX_AGE)
                        if not success:
                            before_response = (not started_response and kind == 'error' and not response
                                               and not event.get('response_id'))
                            reject(downstream, gw, account, session, event, before_response=before_response)
                            return
                        stage = 'idle'
                        downstream.send_json(event)
    except (OverflowError, ValueError, ProtocolError):
        if stage == 'upload':
            stage = 'invalid'  # malformed/oversized input is not a transient upload failure
        raise
    finally:
        ticket = downstream.ticket
        if ticket and not ticket.done:
            # An incomplete upload can no longer be submitted once its owner exits.
            safe = not ticket.submitted and stage == 'upload'
            kind = 'siwc.ws.unavailable' if safe else 'siwc.ws.unknown'
            # Only the scoped subscriber can see this, after all missing frames.
            # It describes a lost stream, NOT a rejection or proof of non-execution.
            if busy and stage == 'streaming' and downstream.upstream_lost:
                kind = UPSTREAM_INTERRUPTED
            marker = {'type': kind}
            if upstream_timeout:
                marker['reason'] = 'upstream_timeout'
            ticket.append(kind, encode(marker))
        if busy:
            gw.log.info('WS interrupted stage=%s upstream_lost=%s', stage, downstream.upstream_lost)
            with gw.LOCK:
                routes.track(session, account['id'], -1)
        if upstream:
            upstream.close()


def handle_upgrade(handler, gw):
    handler.close_connection = True
    headers = handler.headers
    if (handler.path != '/v1/responses' or 'Origin' in headers or 'Transfer-Encoding' in headers
            or 'Content-Length' in headers or 'X-SIWC-Single-Attempt' in headers
            or len(headers.get_all('Authorization', [])) > 1):
        handler._send(400, {'error': {'message': 'invalid WebSocket handshake'}})
        return
    if not handler._auth():
        return
    if not SLOTS.acquire(blocking=False):
        handler._send(503, {'error': {'message': 'WebSocket capacity reached'}})
        return
    client = None
    try:
        try:
            gw.session_route({}, headers)  # reject unknown or duplicate route before upgrading
            if len(base64.b64decode(headers.get('Sec-WebSocket-Key', ''), validate=True)) != 16:
                raise ValueError()
            limit = min(LIMIT, (gw.MAX_REQUEST_MIB or 128) * 1024 * 1024)
            peer = Socket(handler.connection, ConnectionType.SERVER, limit)
            request_headers = [(k.encode('ascii'), v.encode('latin1')) for k, v in headers.items()]
            peer.proto.initiate_upgrade_connection(request_headers, handler.path)
            if not isinstance(next(peer.proto.events(), None), ws.Request):
                raise ValueError()
        except (ProtocolError, h11.ProtocolError, ValueError, gw.ApiError):
            handler._send(400, {'error': {'message': 'invalid WebSocket handshake'}})
            return
        client = peer
        client.send(ws.AcceptConnection())
        relay(client, gw, headers)
    except (OSError, Closed):
        pass
    except Exception as exc:
        # Do not turn an upgraded socket into an HTTP response, or log prompts/credentials.
        gw.log.warning('WS closed: %s', type(exc).__name__)
        if client:
            client.close(1009 if isinstance(exc, OverflowError) else 1011)
            client = None
    finally:
        try:
            if client:
                client.close()
        finally:
            SLOTS.release()
