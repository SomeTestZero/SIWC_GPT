"""Loopback tests for the optional wsproto adapter. No account state or upstream calls."""
import contextlib
import http.client
import json
import socket
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from unittest.mock import Mock, patch

import siwc_gateway as gw

try:
    import siwc_ws as transport
    from wsproto import ConnectionType, events as ws
except ModuleNotFoundError as error:
    if error.name not in ('wsproto', 'h11'):
        raise
    transport = None


def pair():
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        a = socket.create_connection(listener.getsockname(), timeout=4)
        b, _ = listener.accept()
    return a, b


def handshake(peer):
    peer.sock.settimeout(5)
    peer.proto.receive_data(peer.sock.recv(8192))
    return next(peer.proto.events())


def open_client(port, route='codex'):
    sock = socket.create_connection(('127.0.0.1', port), timeout=4)
    peer = transport.Socket(sock, ConnectionType.CLIENT)
    try:
        peer.send(ws.Request(host='127.0.0.1', target='/v1/responses', extra_headers=[
            (b'Authorization', b'Bearer test'), (b'X-SIWC-Upstream', route.encode()), (b'session-id', b'x')]))
        if not isinstance(handshake(peer), ws.AcceptConnection):
            raise RuntimeError('handshake denied')
        return peer
    except BaseException:
        sock.close()
        raise


def messages(peer):
    while True:
        yield from peer.receive()


def body(**extra):
    return {**dict(type='response.create', model='gpt-6.3-astra', input=[{'role': 'user', 'content': 'short'}],
                   prompt_cache_key='x', store=False, stream=True), **extra}


class Provider:
    """Real framed duplex TCP without external TLS, including a synthetic Pi read call."""
    def __init__(self):
        self.requests = []
        self.connections = []
        self.wire = []
        self.errors = []
        self.refuse = False
        self.events = {}
        self.break_after_send = False
        self.drop_after_events = {}
        self.wait_for_interrupt = False
        self.disconnected = threading.Event()

    def connect(self, base, headers):
        self.connections.append((base, headers))
        if self.refuse:
            raise transport.Refused(404)
        a, b = pair()
        client = transport.Socket(a, ConnectionType.CLIENT)
        server = transport.Socket(b, ConnectionType.SERVER)
        client.send(ws.Request(host='127.0.0.1', target='/v1/responses'))
        assert isinstance(handshake(server), ws.Request)
        server.send(ws.AcceptConnection())
        assert isinstance(handshake(client), ws.AcceptConnection)
        threading.Thread(target=self.respond, args=(server,), daemon=True).start()
        return client

    def respond(self, peer):
        close_code = 1000
        try:
            for data in messages(peer):
                self.requests.append(data)
                n = len(self.requests)
                self.wire.append((len(transport.encode(data).encode()), bool(data.get('previous_response_id'))))
                if self.break_after_send:
                    return
                # Closing with an unread pong can reset TCP and lose the final
                # synthetic frame, changing which interrupted turn we test.
                if n not in self.drop_after_events:
                    peer.send(ws.Ping(payload=b'ok'))
                last = None
                for event in self.events.get(n, ()):
                    peer.send_json(event)
                    last = event['type']
                if n in self.drop_after_events:
                    close_code = self.drop_after_events[n]
                    return
                if self.wait_for_interrupt or last in transport.TERMINAL:
                    # Drain the pong and wait for gateway close, not a TCP reset.
                    continue
                rid = 'resp_' + str(n)
                peer.send_json({'type': 'response.created', 'response': {'id': rid, 'status': 'in_progress'}})
                if n == 1 and any(t.get('name') == 'curr_time' for t in data.get('tools', [])):
                    item = {'type': 'function_call', 'name': 'curr_time', 'call_id': 'call_time', 'id': 'fc_time',
                            'arguments': '{}', 'status': 'completed'}
                elif n == 1:
                    item = {'type': 'function_call', 'name': 'read', 'call_id': 'call_1', 'id': 'fc_1',
                            'arguments': '{"path":"note.txt"}', 'status': 'completed'}
                else:
                    item = {'type': 'message', 'role': 'assistant', 'id': 'msg_' + str(n), 'phase': 'final_answer',
                            'status': 'completed', 'content': [{'type': 'output_text', 'text': 'OK', 'annotations': []}]}
                for kind in ('added', 'done'):
                    peer.send_json({'type': 'response.output_item.' + kind, 'output_index': 0, 'item': item})
                peer.send_json({'type': 'response.completed', 'response': {'id': rid, 'status': 'completed',
                                'reasoning': data.get('reasoning'), 'output': [item],
                                'usage': {'input_tokens': 1200, 'output_tokens': 3,
                                'input_tokens_details': {'cached_tokens': 1024}, 'total_tokens': 1203}}})
        except (transport.Closed, OSError):
            pass
        except Exception as exc:
            self.errors.append(type(exc).__name__)
        finally:
            peer.close(close_code)
            self.disconnected.set()


class LoopbackHandler(gw.Handler):
    def end_headers(self):
        # Don't leave the mock capability probe on keep-alive when the Pi subprocess exits.
        if self.path.partition('?')[0] == '/v1/capabilities':
            self.send_header('Connection', 'close')
        super().end_headers()


@contextlib.contextmanager
def fixture(codex_count=1):
    if transport is None:
        raise RuntimeError('requires requirements-ws.txt')
    accounts = [dict(id=k, type=k, account_id='fixture', tokens={'access_token': 'fake'},
                     expires_at=gw.now()+3600, models=[]) for k in ('codex', 'siwc')]
    for i in range(1, codex_count):
        accounts.insert(i, dict(accounts[0], id=f'codex-{i}', account_id=f'fixture-{i}'))
    state = {'accounts': accounts, 'api_key': 'test', 'rr_index': 0}
    mock = Provider()
    with patch.multiple(gw, WS=transport, STATE=state, ROUTES=gw.SessionRoutes(), save_state=Mock()), \
            patch.object(transport, 'connect', side_effect=mock.connect), \
            patch.object(gw, 'upstream_open', side_effect=AssertionError('no live upstream allowed')), \
            ThreadingHTTPServer(('127.0.0.1', 0), LoopbackHandler) as server:
        runner = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        runner.start()
        try:
            yield server.server_port, mock, accounts
        finally:
            server.shutdown()
            runner.join(3)


@unittest.skipUnless(transport, 'optional wsproto not installed')
class WebSocketTests(unittest.TestCase):
    def setUp(self):
        stack = contextlib.ExitStack()
        self.addCleanup(stack.close)
        self.port, self.mock, self.accounts = stack.enter_context(fixture())

    def client(self, route='codex'):
        c = open_client(self.port, route)
        self.addCleanup(c.close)
        return c

    def test_upgrade_gate(self):
        for path, kwargs, expected in [('/v1/responses', {}, 401),
                ('/v1/responses?key=test', {}, 400), ('/v1/responses', {'Origin': 'https://invalid.invalid'}, 400),
                ('/v1/responses', {'Authorization': 'Bearer test', 'X-SIWC-Upstream': 'bad'}, 400)]:
            conn = http.client.HTTPConnection('127.0.0.1', self.port, timeout=3)
            try:
                conn.request('GET', path, headers={'Upgrade': 'websocket', 'Connection': 'Upgrade', **kwargs})
                self.assertEqual(conn.getresponse().status, expected)
            finally:
                conn.close()
        self.assertFalse(self.mock.connections)

    @staticmethod
    def roundtrip(peer, req):
        peer.send_json(req)
        return next(e for e in messages(peer) if e['type'] in transport.TERMINAL)

    def test_two_turns_same_account_and_connection(self):
        c = self.client('siwc')
        first = self.roundtrip(c, body())
        self.assertEqual(first['response']['usage']['input_tokens_details']['cached_tokens'], 1024)
        output = [{'type': 'function_call_output', 'call_id': 'call_1', 'output': '你好'}]
        second = self.roundtrip(c, body(previous_response_id='resp_1', input=output))
        self.assertEqual(second['response']['id'], 'resp_2')
        self.assertEqual(len(self.mock.connections), 1)
        base, headers = self.mock.connections[0]
        self.assertEqual(base, gw.API_BASE)
        self.assertEqual(headers, {'Authorization': 'Bearer fake'})
        self.assertEqual(self.mock.requests[-1]['input'], output)
        self.assertNotIn('stream', self.mock.requests[-1])
        self.assertEqual(self.accounts[1]['successes'], 2)
        self.assertEqual(self.accounts[1]['requests'], 2)
        self.assertFalse(self.mock.errors)

    def test_codex_warmup_user_turns_and_usage(self):
        def turn(kind, ident, **extra):
            details = dict(thread_id='parent', request_kind=kind, turn_id=ident, **extra)
            return {'thread_id': 'parent', 'turn_id': ident, 'x-codex-turn-metadata': json.dumps(details)}

        peer = self.client()
        self.mock.events[1] = [{'type': 'response.completed', 'response': {
            'id': 'warm', 'status': 'completed', 'output': [], 'usage': {'input_tokens': 2}}}]
        warm = body(generate=False, input=[], client_metadata=turn('prewarm', '', model=transport.MODEL))
        self.roundtrip(peer, warm)
        self.assertIs(self.mock.requests[0]['generate'], False)
        self.assertEqual(self.mock.requests[0]['input'], [])
        self.assertFalse(gw.ROUTES.usage.previous)
        meta = turn('turn', 'one', turn_started_at_unix_ms=1000, turn_trigger='user', reasoning_effort='low')
        meta.update(root_turn_id='one', parent_turn_id='parent-turn')
        self.roundtrip(peer, body(previous_response_id='warm', client_metadata=meta))
        self.assertNotIn('generate', self.mock.requests[1])
        self.assertEqual(self.mock.requests[1]['client_metadata'], meta)
        self.roundtrip(peer, body(previous_response_id='resp_2', client_metadata=turn('turn', 'two')))
        compact = turn('compaction', 'two', compaction={'phase': 'mid_turn'})
        self.roundtrip(peer, body(previous_response_id='resp_3', client_metadata=compact,
                                  input=[{'type': 'compaction_trigger'}]))
        self.assertEqual(self.mock.requests[-1]['client_metadata'], compact)
        self.assertEqual(len(self.mock.connections), 1)
        usage = gw.admin_status()['usage_5h']
        self.assertEqual(usage['channels']['codex:ws_warmup']['input_tokens'], 2)
        self.assertEqual(usage['channels']['codex:ws_full']['responses'], 1)
        self.assertEqual(usage['channels']['codex:ws_delta']['responses'], 2)
        self.assertEqual(usage['overall']['same']['responses'], 2)
        self.assertFalse(gw.ROUTES.in_flight)

    def test_warmup_is_only_an_empty_non_generating_first_create(self):
        warm = body(generate=False, input=[])
        digest = transport.validate_create(warm.copy(), None, None)
        for bad in (body(input=[]), body(generate=False), body(input=[], generate=0), body(input=[], generate=None),
                    body(input=[], generate=True), body(input=[], generate='false'), dict(warm, store=True),
                    dict(warm, background=True), dict(warm, previous_response_id='earlier')):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                transport.validate_create(bad, None, None)
        with self.assertRaises(ValueError):
            transport.validate_create(warm, 'previous', digest)
        with self.assertRaises(ValueError):
            transport.validate_create(body(previous_response_id='wrong'), 'warm', digest)
        with self.assertRaises(ValueError):
            transport.validate_create(body(previous_response_id='warm', tools=[{}]), 'warm', digest)

    def test_codex_timed_tool_delta_and_compaction_keep_original_metadata(self):
        peer = self.client()
        clock = 'x-codex-ws-stream-request-start-ms'
        meta = {'thread': 'stable', clock: '1800000000000'}
        settings = {'reasoning': {'effort': 'disabled', 'context': 'all_turns'}, 'client_metadata': meta}
        tools = {'type': 'additional_tools', 'tools': [{'type': 'namespace', 'name': 'functions', 'tools': []}]}
        self.roundtrip(peer, body(**settings, input=[tools, {'role': 'user', 'content': 'time'}]))
        # Codex updates its send time on each create; object order is not semantic.
        delta = body(previous_response_id='resp_1', reasoning={'context': 'all_turns', 'effort': 'disabled'},
                     stream_options={'include_usage': True},
                     client_metadata={clock: '1800000000001', 'thread': 'stable',
                                      'ws_request_header_traceparent': 'trace', 'ws_request_header_tracestate': 'test'},
                     input=[{'type': 'custom_tool_call_output', 'call_id': 'c', 'output': 'UTC'}, tools])
        self.roundtrip(peer, dict(reversed(list(delta.items()))))
        window = {'type': 'compaction', 'encrypted_content': 'opaque'}
        self.mock.events[3] = [{'type': 'response.completed', 'response': {
            'id': 'resp_3', 'status': 'completed', 'output': [window]}}]
        self.roundtrip(peer, body(previous_response_id='resp_2', **settings, input=[{'type': 'compaction_trigger'}]))
        # A full reconstruction after compaction can replace the baseline, including effort.
        self.roundtrip(peer, body(input=[window], reasoning={'effort': 'max'}))
        self.roundtrip(peer, body(previous_response_id='resp_4', reasoning={'effort': 'max'},
                                  client_metadata={clock: '1800000000002'}))
        self.assertEqual([d for _, d in self.mock.wire], [False, True, True, False, True])
        self.assertEqual(self.mock.requests[0]['client_metadata'], meta)
        self.assertEqual(self.mock.requests[1], {k: v for k, v in delta.items() if k != 'stream'})
        self.assertEqual(self.mock.requests[3]['input'], [window])
        self.assertEqual(len(self.mock.connections), 1)
        self.assertFalse(self.mock.errors)

    def test_codex_timestamp_is_not_a_wildcard_for_changed_settings(self):
        clock = 'x-codex-ws-stream-request-start-ms'
        metadata = {clock: '1800000000010', 'thread': 'main'}
        full = body(client_metadata=metadata, reasoning={'effort': 'high'}, tools=[{'name': 'a'}, {'name': 'b'}])
        fingerprint = transport.validate_create(full, None, None)
        delta = dict(full, previous_response_id='last', client_metadata={**metadata, clock: '1800000000011'})
        self.assertEqual(transport.validate_create(delta, 'last', fingerprint), fingerprint)
        for change in ({'client_metadata': {**metadata, 'thread': 'other'}},
                       {'client_metadata': {**metadata, 'unknown': 'added'}},
                       {'client_metadata': {**metadata, clock: {'other': 1}}},
                       {'client_metadata': {clock: '1800000000011'}}, {clock: '1800000000011'},
                       {'reasoning': {'effort': 'max'}}, {'tools': list(reversed(full['tools']))},
                       {'prompt_cache_key': 'other'}, {'previous_response_id': 'wrong'},
                       {'instructions': 'changed'}, {'service_tier': 'priority'}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                transport.validate_create({**delta, **change}, 'last', fingerprint)

    def test_codex_turn_metadata_cannot_change_identity_or_unknown_fields(self):
        name = 'x-codex-turn-metadata'
        raw = {'thread_id': 'same', 'session_id': 'same', 'turn_id': 'one', 'window_number': 0}
        meta = {name: json.dumps(raw), 'turn_id': 'one'}
        fingerprint = transport.validate_create(body(client_metadata=meta), None, None)
        for change in ({'session_id': 'other'}, {'thread_id': 'other'}, {'window_number': 1}, {'future': True}):
            updated = {**meta, name: json.dumps(dict(raw, turn_id='two', **change))}
            with self.subTest(change=change), self.assertRaises(ValueError):
                transport.validate_create(body(previous_response_id='last', client_metadata=updated), 'last', fingerprint)
        for value in ('not JSON', '[]', '{}', {'turn_id': 'other'}):
            with self.subTest(value=value), self.assertRaises(ValueError):
                transport.validate_create(body(previous_response_id='last', client_metadata={name: value}), 'last', fingerprint)

    def test_parallel_codex_sockets_share_affinity_not_response_ids(self):
        root, worker = self.client(), self.client()
        self.roundtrip(root, body())
        task = {'type': 'agent_message', 'author': '/root', 'recipient': '/root/read', 'content': []}
        self.roundtrip(worker, body(input=[task]))  # Same prompt_cache_key, different connection.
        owner = next(iter(gw.ROUTES.bindings.values()))
        self.roundtrip(root, body(previous_response_id='resp_1'))
        self.assertTrue(gw.ROUTES.owns(owner))
        self.roundtrip(worker, body(previous_response_id='resp_2'))
        self.assertEqual(len(self.mock.connections), 2)
        self.assertEqual(self.accounts[0]['successes'], 4)
        self.assertEqual(len(gw.ROUTES.bindings), 1)
        self.assertFalse(gw.ROUTES.in_flight)
        root.send_json(body(previous_response_id='resp_4'))  # Worker's response cannot seed the parent.
        with self.assertRaises(transport.Closed):
            next(messages(root))
        self.assertEqual(len(self.mock.requests), 4)

    def test_expired_or_evicted_binding_cannot_be_rejoined_by_an_old_socket(self):
        for reason in ('expiry', 'eviction'):
            with self.subTest(reason=reason):
                peer = self.client()
                first = self.roundtrip(peer, body())
                with gw.LOCK:
                    pin = next(iter(gw.ROUTES.bindings.values()))
                    if reason == 'expiry':
                        pin.last_used -= gw.ROUTES.ttl + 1
                        gw.ROUTES.loads()
                    else:
                        gw.ROUTES.capacity = 1
                        gw.account_order(gw.session_route({'prompt_cache_key': 'another'}))
                    self.assertFalse(gw.ROUTES.owns(pin))
                self.roundtrip(self.client(), body())
                peer.send_json(body(previous_response_id=first['response']['id']))
                self.assertEqual(next(messages(peer))['type'], 'siwc.ws.unavailable')
        self.assertEqual(len(self.mock.requests), 4)

    def test_stale_socket_stays_retired_after_rebinding_to_same_account(self):
        peer = self.client()
        self.roundtrip(peer, body())
        other = self.add_alternative()
        route = gw.session_route(body(), {'X-SIWC-Upstream': 'codex'})
        with gw.LOCK:
            gw.ROUTES.bind(route, other['id'])
            gw.ROUTES.bind(route, self.accounts[0]['id'])
        peer.send_json(body(previous_response_id='resp_1'))
        self.assertEqual(next(messages(peer))['type'], 'siwc.ws.unavailable')
        self.assertEqual(len(self.mock.requests), 1)

    def test_continuations_are_socket_local(self):
        c = self.client()
        self.roundtrip(c, body())
        other = self.client()
        other.send_json(body(previous_response_id='resp_1'))
        with self.assertRaises(transport.Closed):
            next(messages(other))
        self.assertEqual(len(self.mock.requests), 1)
        self.assertEqual(len(self.mock.connections), 1)

    def test_rotation_or_disabled_account_cannot_receive_delta(self):
        c = self.client()
        self.roundtrip(c, body())
        self.accounts[0]['tokens']['access_token'] = 'replaced'
        c.send_json(body(previous_response_id='resp_1'))
        self.assertEqual(next(messages(c)), {'type': 'siwc.ws.unavailable'})
        self.assertEqual(len(self.mock.requests), 1)

    def test_fragmented_message_and_limit(self):
        with patch.object(gw, 'MAX_REQUEST_MIB', 1):
            c = self.client()
            data = transport.encode(body())
            c.send(ws.TextMessage(data=data[:23],message_finished=False))
            c.send(ws.TextMessage(data=data[23:]))
            next(e for e in messages(c) if e['type']=='response.completed')
            c.send(ws.TextMessage(data='a' * 600000,message_finished=False))
            c.send(ws.TextMessage(data='b' * 600000))
            with self.assertRaises((transport.Closed, ConnectionResetError)):
                next(messages(c))
            self.assertEqual(len(self.mock.requests), 1)

    def test_disallowed_changes(self):
        digest = transport.validate_create(body(), None, None)
        for change in ({'previous_response_id':'older'}, {'previous_response_id':'last','tools':[{}]},
                       {'input':[]}, {'store':True}, {'background':True}, {'stream_id':'other'},
                       {'model':'other'}, {'prompt_cache_key':''}, {'type':'response.cancel'}):
            with self.assertRaises(ValueError):
                transport.validate_create(body(**change), 'last', digest)

    def add_alternative(self):
        second = dict(self.accounts[0], id='alternate', account_id='fixture-2')
        self.accounts.append(second)
        return second

    def test_early_limit_cools_then_next_connection_switches_and_sticks(self):
        second = self.add_alternative()
        first = self.accounts[0]
        self.mock.events[1] = [{'type': 'error', 'status_code': 429, 'headers': {'Retry-After': '120'},
                                'error': {'type': 'usage_limit_reached', 'resets_in_seconds': 7200,
                                          'message': 'private'}}]
        message = self.roundtrip(self.client(), body())
        self.assertTrue(message['retryable'])
        self.assertNotIn('private', str(message))
        self.assertGreater(first['cooldown_until'], gw.now() + 110)
        self.assertLess(first['cooldown_until'], gw.now() + 121)
        self.assertGreater(first['quota_hold']['until'], gw.now() + 7190)
        self.assertEqual(gw.acct_summary(first)['cooldown_reason'], 'quota')
        self.assertEqual(len(self.mock.requests), 1)
        self.assertEqual(self.roundtrip(self.client(), body())['type'], 'response.completed')
        self.probe_healthy(first)
        self.assertNotIn('quota_hold', first)
        self.assertEqual(gw.acct_summary(first)['cooldown_reason'], 'rate_limit')
        self.assertFalse(gw.available(first, gw.now()))
        first['cooldown_until'] = 0  # Retry-After elapsed.
        self.assertEqual(self.roundtrip(self.client(), body())['type'], 'response.completed')
        self.assertEqual(second['successes'], 2)
        self.assertEqual([h['chatgpt-account-id'] for _, h in self.mock.connections],
                         ['fixture', 'fixture-2', 'fixture-2'])

    def test_late_rejection_does_not_move_new_owner_or_retry(self):
        self.add_alternative()
        old, new = (gw.session_route(body()) for _ in range(2))
        account = gw.account_order(old)[0]
        gw.account_order(new)
        client = Mock()
        transport.reject(client, gw, account, old, {'status_code': 429}, before_response=True)
        self.assertFalse(client.send_json.call_args.args[0]['retryable'])
        self.assertTrue(gw.ROUTES.owns(new))
        self.assertEqual(new.account_id, account['id'])

    def test_exhausted_quota_does_not_send_delta_or_contact_upstream_again(self):
        self.add_alternative()
        c = self.client()
        self.roundtrip(c, body())
        self.accounts[0]['quota'] = {'checked_at': gw.now(), 'summary': {
            'limit_reached': True, 'primary': {'reset_at': gw.now() + 300, 'used_percent': 100}}}
        c.send_json(body(previous_response_id='resp_1'))
        self.assertEqual(next(messages(c))['type'], 'siwc.ws.unavailable')
        self.assertEqual(len(self.mock.requests), 1)
        self.roundtrip(self.client(), body())
        self.assertEqual(self.mock.connections[-1][1]['chatgpt-account-id'], 'fixture-2')
        self.assertNotIn('previous_response_id', self.mock.requests[-1])

    def test_handshake_limit_retires_pin_without_submitting(self):
        self.add_alternative()
        with patch.object(transport, 'connect', side_effect=transport.Refused(429, '123')):
            message = self.roundtrip(self.client(), body())
        self.assertTrue(message['retryable'])
        self.assertGreater(self.accounts[0]['cooldown_until'], gw.now() + 120)
        self.assertFalse(self.mock.requests)
        # Retry-After can expire before Pi's backoff. Keep the new binding.
        self.accounts[0]['cooldown_until'] = 0
        self.roundtrip(self.client(), body())
        self.assertEqual(self.mock.connections[0][1]['chatgpt-account-id'], 'fixture-2')

    def probe_healthy(self, account):
        wham = b'{"rate_limit":{"allowed":true,"limit_reached":false}}'
        with patch.object(gw, 'now', return_value=gw.now() + 1), patch.object(
                gw, 'http_req', side_effect=[(200, {}, wham), (200, {}, b'{}')]):
            gw.probe_quota(account)

    def test_long_ws_quota_recovers_on_probe_without_manual_toggle(self):
        account = self.accounts[0]
        self.mock.events[1] = [{'type': 'error', 'status_code': 429, 'error': {
            'type': 'usage_limit_reached', 'resets_in_seconds': 262498, 'message': 'private'}}]
        self.assertEqual(self.roundtrip(self.client(), body())['code'], 'siwc_ws_busy')
        self.assertEqual(account['quota_hold']['source'], 'ws')
        self.assertNotIn('private', str(account))
        self.assertEqual(self.roundtrip(self.client(), body())['code'], 'siwc_ws_unavailable')
        self.probe_healthy(account)
        self.assertEqual(self.roundtrip(self.client(), body())['type'], 'response.completed')
        self.assertEqual(len(self.mock.requests), 2)
        self.assertEqual(account['failures'], 1)

    def test_rate_event_blocks_only_the_next_create_and_preserves_strict_route(self):
        until = gw.now() + 3600
        self.mock.events[1] = [{'type': 'codex.rate_limits', 'rate_limits': {'allowed': False,
                                'primary': {'used_percent': 100, 'reset_at': until}}}]
        peer = self.client()
        self.assertEqual(self.roundtrip(peer, body())['type'], 'response.completed')
        self.assertEqual(gw.effective_cooldown(self.accounts[0]), (until, 'quota'))
        self.assertEqual(self.accounts[0]['quota_hold']['source'], 'ws_window')
        self.assertEqual(self.accounts[0].get('failures', 0), 0)
        peer.send_json(body(previous_response_id='resp_1'))
        self.assertEqual(next(messages(peer))['type'], 'siwc.ws.unavailable')
        self.assertEqual(self.roundtrip(self.client(), body())['code'], 'siwc_ws_unavailable')
        self.assertEqual(len(self.mock.requests), 1)
        self.probe_healthy(self.accounts[0])
        self.assertEqual(self.roundtrip(self.client(), body())['type'], 'response.completed')

    def test_created_or_failed_response_is_not_a_pre_generation_rejection(self):
        self.add_alternative()
        self.mock.events[1] = [{'type': 'response.created', 'response': {'id': 'started'}},
                               {'type': 'error', 'status_code': 429}]
        self.mock.events[2] = [{'type': 'response.failed', 'response': {'status': 'failed',
                                'error': {'code': 'rate_limit_exceeded'}}}]
        for _ in range(2):
            message = self.roundtrip(self.client(), body())
            self.assertFalse(message['retryable'])
            self.accounts[0]['cooldown_until'] = 0
        self.assertEqual(len(self.mock.requests), 2)

    def test_application_limit_redacted_and_not_replayed(self):
        event = {'type':'error', 'status_code':429, 'headers':{'x-info':'private'},
                 'error':{'type':'usage_limit', 'message':'private'}}
        account = self.accounts[0]
        self.assertFalse(transport.record(gw, account, None, event))
        self.assertGreater(account['quota_hold']['until'], gw.now())
        self.assertNotIn('private', str(account))
        message = transport.client_error(event)
        self.assertEqual(message['code'], 'siwc_ws_busy')
        self.assertEqual(message['status_code'], 429)
        # Only the transport may convert a confirmed early rejection to HTTP 429.
        self.assertNotIn('429', message['message'])
        self.assertNotIn('private', str(message))
        with patch.object(transport, 'connect', side_effect=transport.Refused(429)):
            c = self.client('siwc')
            c.send_json(body())
            message = next(messages(c))
            self.assertEqual(message['type'], 'error')
            self.assertFalse(message['retryable'])
            self.assertFalse(self.mock.requests)

    def test_handshake_401_renews_once_on_same_account_without_resubmitting(self):
        a = self.accounts[0]
        def renew(account, **kwargs):
            account['tokens']['access_token'] = 'renewed'
            return True
        def handshake_once(base, auth):
            if auth['Authorization'] == 'Bearer fake':
                raise transport.Refused(401)
            return self.mock.connect(base, auth)
        with patch.object(gw, 'refresh_account', side_effect=renew) as refresh, \
                patch.object(transport, 'connect', side_effect=handshake_once) as connect:
            self.assertEqual(self.roundtrip(self.client(), body())['type'], 'response.completed')
            refresh.assert_called_once_with(a, force=True, stale_token='fake')
            self.assertEqual(connect.call_count, 2)
        self.assertEqual(len(self.mock.requests), 1)
        self.assertEqual(self.mock.connections[0][1]['Authorization'], 'Bearer renewed')

    def test_denied_handshake_never_submits_or_retries_403(self):
        self.add_alternative()
        for status, renewed, attempts in ((403, False, 1), (401, False, 1), (401, True, 2)):
            with patch.object(gw, 'refresh_account', return_value=renewed) as refresh, \
                    patch.object(transport, 'connect', side_effect=transport.Refused(status)) as connect:
                err = self.roundtrip(self.client(), body())
                self.assertEqual(err['code'], 'siwc_ws_auth')
                self.assertEqual(err['status_code'], status)
                self.assertEqual(refresh.call_count, int(status == 401))
                self.assertEqual(connect.call_count, attempts)
                self.assertFalse(self.mock.requests)

    def prepare(self, client):
        client.send_json({'type': 'siwc.ws.prepare'})
        ready = next(messages(client))
        self.assertEqual(ready['type'], 'siwc.ws.ready')
        return ready['id']

    def resume(self, key, offset=0, route='codex'):
        client = self.client(route)
        client.send_json({'type': 'siwc.ws.resume', 'id': key, 'offset': offset})
        return messages(client)

    def test_upload_budget_grows_with_received_bytes_and_stays_bounded(self):
        self.assertEqual(transport.upload_limit(10, 0), 130)
        self.assertEqual(transport.upload_limit(10, 5 * 1024 * 1024), 450)
        self.assertEqual(transport.upload_limit(10, transport.LIMIT), 910)

    def test_slow_upload_receipts_are_per_create_and_never_replayed(self):
        c = self.client()
        raw = transport.encode(body(input=[{'role': 'user', 'content': '一张图🖼' * 50}]))
        frames = messages(c)
        with patch.multiple(transport, UPLOAD_BASE=0.25, UPLOAD_RATE=200, UPLOAD_IDLE=2, PROGRESS_INTERVAL=0):
            c.send_json({'type': 'siwc.ws.prepare', 'upload_progress': True})
            ready = next(frames)
            self.assertTrue(ready['upload_progress'])
            prefix = raw[:-12]
            c.send(ws.TextMessage(data=prefix, message_finished=False))
            n = 0
            while n < len(prefix.encode()):
                receipt = next(frames)
                self.assertEqual(receipt['type'], 'siwc.ws.upload')
                self.assertFalse(receipt['complete'])
                self.assertGreater(receipt['bytes'], n)
                n = receipt['bytes']
            self.assertEqual(n, len(prefix.encode()))
            self.assertFalse(self.mock.connections)
            time.sleep(0.33)  # longer than the unextended upload budget
            c.send(ws.TextMessage(data=raw[len(prefix):]))
            self.assertEqual(next(frames), {'type': 'siwc.ws.upload', 'bytes': len(raw.encode()), 'complete': True})
            self.assertEqual(next(frames)['type'], 'response.created')
            next(e for e in frames if e['type'] == 'response.completed')
        replay = self.resume(ready['id'])
        self.assertEqual(next(replay)['type'], 'response.created')
        self.assertEqual(next(replay)['type'], 'response.output_item.added')
        self.assertNotIn('upload_progress', self.mock.requests[0])
        self.prepare(c)  # same socket, legacy client has not requested receipts
        c.send_json(body())
        self.assertEqual(next(frames)['type'], 'response.created')
        self.assertEqual(len(self.mock.requests), 2)

    def test_upload_progress_idle_and_absolute_deadline(self):
        raw = transport.encode(body())
        with patch.multiple(transport, UPLOAD_IDLE=0.4, UPLOAD_LIMIT=2):
            c = self.client()
            for i in range(3):
                c.send(ws.TextMessage(data=raw[i:i+1], message_finished=False))
                time.sleep(0.16)
            c.send(ws.TextMessage(data=raw[3:]))
            self.assertEqual(next(messages(c))['type'], 'response.created')
        for idle, limit in ((0.12, 5), (5, 0.12)):
            with patch.multiple(transport, UPLOAD_IDLE=idle, UPLOAD_LIMIT=limit):
                c = self.client()
                key = self.prepare(c)
                c.send(ws.TextMessage(data=raw[:10], message_finished=False))
                rejection = next(messages(c))
                self.assertEqual(rejection, {'type': 'siwc.ws.unavailable', 'reason': 'upload_timeout',
                                             'cause': 'idle' if idle < limit else 'limit', 'bytes': 10})
                self.assertEqual(next(self.resume(key)), rejection)
        self.assertEqual(len(self.mock.requests), 1)

    def test_lost_partial_upload_is_safe_only_after_owner_stops(self):
        c = self.client()
        key = self.prepare(c)
        c.send(ws.TextMessage(data='{', message_finished=False))
        c.sock.close()
        self.assertEqual(next(self.resume(key))['type'], 'siwc.ws.unavailable')
        self.assertFalse(self.mock.connections)

    def test_recovery_replays_only_missing_frames_and_never_counts_twice(self):
        c = self.client()
        key = self.prepare(c)
        self.roundtrip(c, body())
        for id_, offset, route in [(key, 0, 'siwc'), (key, -1, 'codex'), (key, 100, 'codex'), ('bad', 0, 'codex')]:
            self.assertEqual(next(self.resume(id_, offset, route))['type'], 'siwc.ws.unknown')
        replay = self.resume(key, 2)
        self.assertEqual(next(replay)['type'], 'response.output_item.done')
        self.assertEqual(next(replay)['type'], 'response.completed')
        self.assertEqual(self.accounts[0]['successes'], 1)
        self.assertEqual(len(self.mock.requests), 1)
        self.assertNotIn('siwc', transport.encode(self.mock.requests[0]))
        self.prepare(c)  # acknowledges the old response, which can no longer be retrieved
        self.assertEqual(next(self.resume(key))['type'], 'siwc.ws.unknown')

    def test_recovery_expires_and_is_scoped_to_authenticated_session(self):
        c = self.client()
        with patch.object(transport.Recovery, 'TTL', 0.15):
            key = self.prepare(c)
            self.roundtrip(c, body())
        for sid, auth in (('other', 'Bearer test'), ('x', 'Bearer other')):
            sub = Mock()
            transport.Recovery.resume(sub, {'session-id': sid, 'Authorization': auth,
                                            'X-SIWC-Upstream': 'codex'}, {'id': key, 'offset': 0})
            sub.send_json.assert_called_once_with({'type': 'siwc.ws.unknown'})
            sub.send.assert_not_called()
        with transport.Recovery.changed:
            self.assertTrue(transport.Recovery.changed.wait_for(lambda: key not in transport.Recovery.entries, 2))
        self.assertEqual(next(self.resume(key))['type'], 'siwc.ws.unknown')
        self.assertEqual(len(self.mock.requests), 1)

    def test_wrapped_codex_errors_are_redacted_and_only_early_rejections_signal_retry(self):
        for code in ('previous_response_not_found', 'websocket_connection_limit_reached'):
            event = {'type': 'error', 'status': 400, 'error': {'code': code, 'message': 'private'}}
            self.mock.events[len(self.mock.requests) + 1] = [event]
            early = self.roundtrip(self.client(), body())
            self.assertEqual(early['error']['code'], code)
            self.assertEqual(early['code'], code)
            self.assertNotIn('private', str(early))
            self.mock.events[len(self.mock.requests) + 1] = [{'type': 'response.failed', 'response': {
                'id': 'r', 'status': 'failed', 'error': event['error']}}]
            late = self.roundtrip(self.client(), body())
            self.assertEqual(late['status_code'], 400)
            self.assertEqual(late['code'], 'siwc_ws_rejected')
            self.assertNotIn(code, str(late))
        self.assertEqual(len(self.mock.requests), 4)

    def test_codex_status_and_nested_retry_after_without_header_disclosure(self):
        self.mock.events[1] = [{'type': 'error', 'status': 429, 'headers': {'Retry-After': '1'},
            'error': {'message': 'private', 'headers': {'retry-after': '135', 'x-secret': 'private'}}}]
        outcome = self.roundtrip(self.client(), body())
        self.assertFalse(outcome['retryable'])
        self.assertEqual(outcome['status_code'], 429)
        self.assertEqual(outcome['error']['code'], 'siwc_ws_busy')
        self.assertEqual(outcome['error']['message'], outcome['message'])
        self.assertNotIn('private', str(outcome))
        self.assertNotIn('headers', str(outcome))
        self.assertGreater(self.accounts[0]['cooldown_until'], gw.now() + 125)
        self.assertEqual(len(self.mock.requests), 1)

    def test_codex_interrupt_has_its_own_ack_not_a_second_inference(self):
        self.mock.wait_for_interrupt = True
        interrupt = {'type': 'response.interrupt', 'response_id': 'active', 'mode': 'discard_partial_items'}
        ack = {'type': 'response.interrupt.accepted', 'response_id': 'active'}
        terminal = {'type': 'response.incomplete', 'response': {'id': 'active', 'status': 'incomplete'}}
        for i, replies in enumerate(([ack, terminal], [terminal, ack])):
            self.mock.events[2*i+1] = [{'type': 'response.created', 'response': {'id': 'active'}}]
            self.mock.events[2*i+2] = replies
            peer = self.client()
            peer.send_json(body())
            frames = messages(peer)
            self.assertEqual(next(frames)['type'], 'response.created')
            peer.send_json(interrupt)
            self.assertEqual([next(frames), next(frames)], replies)
            self.assertEqual(self.mock.requests[-1], interrupt)
            self.assertFalse(gw.ROUTES.in_flight)
        self.assertEqual(self.accounts[0]['requests'], 2)
        self.assertEqual(self.accounts[0]['successes'], 2)

    def test_codex_interrupt_cannot_target_another_response(self):
        self.mock.wait_for_interrupt = True
        self.mock.events[1] = [{'type': 'response.created', 'response': {'id': 'active'}}]
        peer = self.client()
        peer.send_json(body())
        self.assertEqual(next(messages(peer))['type'], 'response.created')
        peer.send_json({'type': 'response.interrupt', 'response_id': 'other', 'mode': 'discard_partial_items'})
        with self.assertRaises(transport.Closed):
            next(messages(peer))
        self.assertEqual(len(self.mock.requests), 1)
        self.assertFalse(gw.ROUTES.in_flight)

    def test_inflight_recovery_survives_client_tcp_loss(self):
        ready, release = threading.Event(), threading.Event()
        def hold():
            yield {'type': 'response.created', 'response': {'id': 'r'}}
            ready.set()
            release.wait(4)
            yield {'type': 'response.completed', 'response': {'id': 'r', 'status': 'completed'}}
        self.mock.events[1] = hold()
        c = self.client()
        key = self.prepare(c)
        c.send_json(body())
        self.assertTrue(ready.wait(2))
        self.assertEqual(next(messages(c))['type'], 'response.created')
        c.sock.close()
        stream = self.resume(key, 1)
        release.set()
        self.assertEqual(next(stream)['type'], 'response.completed')
        self.assertEqual(len(self.mock.requests), 1)
        self.assertFalse(gw.ROUTES.in_flight)

    def test_only_confirmed_upstream_stream_loss_follows_missing_frames(self):
        c = self.client()
        key = self.prepare(c)
        self.mock.events[1] = [
            {'type': 'response.created', 'response': {'id': 'r', 'status': 'in_progress'}},
            {'type': 'response.output_text.delta', 'delta': 'part'}]
        self.mock.drop_after_events[1] = 1000
        c.send_json(body())
        frames = messages(c)
        self.assertEqual(next(frames)['type'], 'response.created')
        self.assertEqual(next(frames)['delta'], 'part')
        with self.assertRaises(transport.Closed):
            next(frames)
        self.assertEqual(next(self.resume(key, 1, 'siwc'))['type'], 'siwc.ws.unknown')
        missing = self.resume(key, 1)
        self.assertEqual(next(missing)['delta'], 'part')
        self.assertEqual(next(missing), {'type': 'siwc.ws.interrupted'})
        self.assertEqual(len(self.mock.requests), 1)
        self.assertFalse(gw.ROUTES.in_flight)

    def test_policy_close_does_not_signal_retry(self):
        c = self.client()
        key = self.prepare(c)
        self.mock.events[1] = [{'type': 'response.created', 'response': {'id': 'r'}}]
        self.mock.drop_after_events[1] = 1008
        c.send_json(body())
        frames = messages(c)
        self.assertEqual(next(frames)['type'], 'response.created')
        with self.assertRaises(transport.Closed):
            next(frames)
        self.assertEqual(next(self.resume(key, 1)), {'type': 'siwc.ws.unknown'})

    def test_upstream_idle_timeout_is_distinct_from_cancellation(self):
        def hold(release):
            yield {'type': 'response.created', 'response': {'id': 'r'}}
            release.wait(4)
        for n, cancel in enumerate((True, False), 1):
            release = threading.Event()
            self.addCleanup(release.set)
            self.mock.events[n] = hold(release)
            c = self.client()
            key = self.prepare(c)
            with patch.object(gw, 'UPSTREAM_TIMEOUT', 3 if cancel else 0.2):
                c.send_json(body())
                frames = messages(c)
                self.assertEqual(next(frames)['type'], 'response.created')
                if cancel:
                    c.close()
                else:
                    with self.assertRaises(transport.Closed):
                        next(frames)
                expected = {'type': 'siwc.ws.unknown'} if cancel else {
                    'type': 'siwc.ws.interrupted', 'reason': 'upstream_timeout'}
                self.assertEqual(next(self.resume(key, 1)), expected)
            release.set()

    def test_first_response_timeout_does_not_authorize_a_new_create(self):
        release = threading.Event()
        self.addCleanup(release.set)
        def hold():
            release.wait(3)
            yield {'type': 'response.created', 'response': {'id': 'late'}}
        self.mock.events[1] = hold()
        c = self.client()
        key = self.prepare(c)
        with patch.object(gw, 'UPSTREAM_TIMEOUT', 0.2):
            c.send_json(body())
            with self.assertRaises(transport.Closed):
                next(messages(c))
        self.assertEqual(next(self.resume(key)), {'type': 'siwc.ws.unknown', 'reason': 'upstream_timeout'})
        self.assertEqual(len(self.mock.requests), 1)

    def test_recovery_unknown_after_submission_or_buffer_limit(self):
        c = self.client()
        key = self.prepare(c)
        self.mock.break_after_send = True
        c.send_json(body())
        with self.assertRaises(transport.Closed):
            next(messages(c))
        self.assertEqual(next(self.resume(key))['type'], 'siwc.ws.unknown')
        self.mock.break_after_send = False
        c = self.client()
        with patch.object(transport.Recovery, 'MAX_BYTES', 8):
            key = self.prepare(c)
            self.assertEqual(self.roundtrip(c, body())['type'], 'response.completed')
        self.assertEqual(next(self.resume(key))['type'], 'siwc.ws.unknown')
        self.prepare(c)
        self.assertEqual(self.roundtrip(c, body())['type'], 'response.completed')
        self.assertEqual(len(self.mock.requests), 3)

    def test_failure_boundary(self):
        self.mock.refuse = True
        c = self.client()
        c.send_json(body())
        self.assertEqual(next(messages(c)), {'type': 'siwc.ws.unavailable'})
        self.assertEqual(len(self.mock.requests), 0)
        self.mock.refuse = False
        self.mock.break_after_send = True
        c = self.client()
        c.send_json(body())
        with self.assertRaises(transport.Closed):
            next(messages(c))
        self.assertEqual(len(self.mock.requests), 1)
        self.assertNotIn('successes', self.accounts[0])


if __name__ == '__main__':
    # End-to-end Pi RPC fixture on loopback; no production configuration.
    import os
    import subprocess
    with fixture() as (port, mock, _):
        # Request 6: /astra-compact now with automatic compaction off. Report the
        # pre-compaction token count so Pi's threshold check runs before request 7.
        window = {'type': 'compaction', 'id': 'cmp_ws', 'encrypted_content': 'fixture'}
        ack = {'type': 'message', 'id': 'msg_6', 'role': 'assistant', 'status': 'completed',
               'content': [{'type': 'output_text', 'text': 'OK', 'annotations': []}]}
        mock.events[6] = [
            {'type': 'response.created', 'response': {'id': 'resp_6', 'status': 'in_progress'}},
            {'type': 'response.output_item.done', 'output_index': 0, 'item': window},
            {'type': 'response.output_item.done', 'output_index': 1, 'item': ack},
            {'type': 'response.completed', 'response': {'id': 'resp_6', 'status': 'completed',
                'output': [window, ack], 'usage': {'input_tokens': 860000, 'output_tokens': 3, 'total_tokens': 860003}}},
        ]
        subprocess.run(['node', 'pi/test/rpc-smoke.mjs'], check=True, timeout=35,
                       env={**os.environ, 'SIWC_WS_TEST_PORT': str(port)})
        print('upstream wire (bytes, delta)', mock.wire, 'connections', len(mock.connections))
        assert [w[1] for w in mock.wire] == [False, True, True, False, False, False, False]
        manual, after = mock.requests[5:]
        assert manual['context_management'] == [{'type': 'compaction', 'compact_threshold': 2048}]
        assert not manual['tools'] and manual['max_output_tokens'] == 16384
        assert manual['reasoning']['effort'] == 'low' and after['reasoning']['effort'] == 'max'
        assert 'context_management' not in after and window in after['input']
        assert 'synthetic prefix' not in str(after['input'])
        assert all(req.get('service_tier') == 'priority' for req in mock.requests)
        assert len(mock.connections) == 2 and not mock.errors
        assert mock.connections[0][0] == gw.CODEX_API and mock.connections[1][0] == gw.API_BASE
        assert mock.requests[1]['input'][0]['type'] == 'function_call_output'
        assert len(mock.requests[1]['input']) == 1
        assert mock.requests[1]['previous_response_id'] == 'resp_1'
        assert mock.requests[2]['previous_response_id'] == 'resp_2'
        assert mock.requests[3]['text']['verbosity'] == 'high'

    with fixture(codex_count=2) as (port, mock, _):
        mock.events[2] = [{'type': 'error', 'status_code': 429, 'error': {'type': 'usage_limit_reached'}}]
        subprocess.run(['node', 'pi/test/rpc-smoke.mjs'], check=True, timeout=35,
                       env={**os.environ, 'SIWC_WS_TEST_PORT': str(port), 'SIWC_WS_TEST_CLIENT': '1'})
        assert not mock.errors and len(mock.requests) == 4
        first, second, retry, after = mock.requests
        assert all(v['reasoning']['effort'] == 'disabled' and 'service_tier' not in v for v in (first, second, retry))
        assert 'previous_response_id' not in retry and retry['input'][:len(first['input'])] == first['input']
        assert retry['input'][-1] == second['input'][0]
        assert second['previous_response_id'] == 'resp_1' and len(second['input']) == 1
        result = second['input'][0]
        assert result['type'] == 'function_call_output' and result['call_id'] == 'call_time'
        assert 'seconds remaining' in str(result['output'])
        assert 'previous_response_id' not in after and after['reasoning']['effort'] == 'max'
        assert after['service_tier'] == 'priority' and not any(t.get('name') == 'curr_time' for t in after['tools'])

    with fixture(codex_count=2) as (port, mock, _):
        # A 429 on a tool delta forces a full upload. Delay a partial read on
        # the replacement connection longer than Pi's configured SDK timeout.
        mock.events[2] = [{'type': 'error', 'status_code': 429}]
        receive = transport.Downstream.receive
        paused = threading.Event()
        def slow_upload(self):
            yield from receive(self)
            if (self.client.size and self.ticket and not self.ticket.submitted and
                    len(mock.requests) == 2 and not paused.is_set()):
                paused.set()
                time.sleep(1.2)
        with patch.object(transport.Downstream, 'receive', slow_upload):
            subprocess.run(['node', 'pi/test/rpc-smoke.mjs'], check=True, timeout=35,
                           env={**os.environ, 'SIWC_WS_TEST_PORT': str(port), 'SIWC_WS_TEST_UPLOAD': '1'})
        assert paused.is_set() and not mock.errors
        assert [delta for _, delta in mock.wire] == [False, True, False]
        assert mock.requests[2]['input'][-1] == mock.requests[1]['input'][0]

    def disconnect_after_created(provider, *numbers):
        deliver = transport.Downstream.send_json
        def lose_tcp(self, event):
            deliver(self, event)
            if event['type'] == 'response.created' and len(provider.requests) in numbers:
                self.client.sock.shutdown(socket.SHUT_RDWR)
        return patch.object(transport.Downstream, 'send_json', lose_tcp)

    with fixture() as (port, mock, _):
        # Cut the first reply after response.created. Resume and finish the read
        # call once; later lose a delta reference and recover via a full WS create.
        mock.events[3] = [{'type': 'error', 'code': 'previous_response_not_found'}]
        with disconnect_after_created(mock, 1):
            subprocess.run(['node', 'pi/test/rpc-smoke.mjs'], check=True, timeout=35,
                           env={**os.environ, 'SIWC_WS_TEST_PORT': str(port), 'SIWC_WS_TEST_ONLY': '1'})
        assert not mock.errors and [delta for _, delta in mock.wire] == [False, False, True, False, True]
        assert mock.requests[1]['input'][-1]['type'] == 'function_call_output'
        assert mock.requests[3]['input'][-1] == mock.requests[2]['input'][-1]

    with fixture() as (port, mock, _):
        # First lose the downstream in "on" mode. Then lose both connections:
        # "partial reply" arrives only in the recovered tail before the marker.
        for n in (2, 4, 5, 6, 7):
            mock.events[n] = [{'type': 'response.created', 'response': {'id': f'resp_{n}', 'status': 'in_progress'}}]
            mock.drop_after_events[n] = 1000
        mock.events[2].extend([
            {'type': 'response.output_item.added', 'output_index': 0, 'item': {
                'type': 'message', 'id': 'msg_2', 'role': 'assistant', 'status': 'in_progress', 'content': []}},
            {'type': 'response.content_part.added', 'output_index': 0, 'content_index': 0,
                'part': {'type': 'output_text', 'text': '', 'annotations': []}},
            {'type': 'response.output_text.delta', 'output_index': 0, 'content_index': 0, 'delta': 'partial reply'}])
        mock.events[6].append({'type': 'response.output_item.added', 'output_index': 0, 'item': {
            'type': 'function_call', 'id': 'fc_6', 'name': 'read', 'call_id': 'call_6', 'arguments': ''}})
        with disconnect_after_created(mock, 1, 2):
            subprocess.run(['node', 'pi/test/rpc-smoke.mjs'], check=True, timeout=35,
                           env={**os.environ, 'SIWC_WS_TEST_PORT': str(port), 'SIWC_WS_TEST_INTERRUPT': '1'})
        assert not mock.errors and len(mock.requests) == 8
        assert 'explicit follow-up' in str(mock.requests[-1]['input'][-1])
        # Compare complete upstream frames, not just the final text. Neither a
        # synthetic prompt nor the interrupted assistant output may be appended.
        assert mock.requests[2] == mock.requests[1]
        assert mock.requests[4] == mock.requests[3]
        items = mock.requests[2]['input']
        assert items[-1]['type'] == 'function_call_output'
        assert len([i for i in items if i.get('type') == 'function_call_output']) == 1
        assert 'partial reply' not in str(mock.requests[2:])

    with fixture(codex_count=8) as (port, mock, accounts):
        # A tool result delta is rejected three times; only Pi may retry. Then
        # reject four attempts with a spare account to test the hard budget.
        for n in (2, 3, 4, 7, 8, 9, 10):
            mock.events[n] = [{'type': 'error', 'status_code': 429, 'error': {'type': 'usage_limit_reached'}}]
        mock.events[11] = [{'type': 'response.created', 'response': {'id': 'started', 'status': 'in_progress'}},
                           {'type': 'error', 'status_code': 429}]
        subprocess.run(['node', 'pi/test/rpc-smoke.mjs'], check=True, timeout=35,
                       env={**os.environ, 'SIWC_WS_TEST_PORT': str(port), 'SIWC_WS_TEST_RETRY': '1'})
        assert not mock.errors and len(mock.requests) == 11
        assert [i for i, (_, delta) in enumerate(mock.wire, 1) if delta] == [2, 6, 7]
        assert len({h['chatgpt-account-id'] for _, h in mock.connections}) == 8
        assert all(r['input'] == mock.requests[4]['input'] for r in mock.requests[2:4])
        assert mock.requests[4]['input'][-1]['type'] == 'function_call_output'
        assert mock.requests[5]['previous_response_id'] == 'resp_5'
        assert len({r['prompt_cache_key'] for r in mock.requests}) == 1
