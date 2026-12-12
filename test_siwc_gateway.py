"""Offline gateway contract tests; never use real tokens or upstream services."""
import base64
import hashlib
import io
import json
import os
import tempfile
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import siwc_gateway as gw


def jwt(claims):
    return 'eyJ9.' + base64.urlsafe_b64encode(json.dumps(claims).encode()).decode().rstrip('=') + '.test'


def tokens(account_id='test-account'):
    return {'access_token': jwt({'exp': int(gw.now()) + 4000}), 'refresh_token': 'initial-rt',
            'id_token': jwt({'email': 'test@example.invalid', 'https://api.openai.com/auth': {
                'chatgpt_account_id': account_id, 'chatgpt_plan_type': 'plus'}}), 'expires_in': 5000}


def sse_response(*events):
    resp = io.BytesIO(b''.join(b'data: ' + json.dumps(e).encode() + b'\n\n' for e in events))
    resp.headers = {}
    return resp


class CaptureHandler:
    def __init__(self):
        self.frames = []
        self.wfile = io.BytesIO()

    def send_response(self, *args):
        pass

    def send_header(self, *args):
        pass

    def end_headers(self):
        pass

    def sse_write(self, obj):
        self.frames.append(obj)


class GatewayTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.store = Path(temp.name) / 'credentials.json'
        state = {'accounts': [], 'pending_logins': {}, 'rr_index': 0, 'api_key': 'test'}
        fake = patch.multiple(gw, CRED_PATH=str(self.store), STATE=state, REFRESH_LOCKS={})
        fake.start()
        self.addCleanup(fake.stop)

    def test_legacy_state_migrates_without_resetting(self):
        legacy = {'id': 'acct1', 'tokens': tokens(), 'requests': 20, 'failures': 3}
        self.store.write_text(json.dumps({'accounts': [legacy], 'api_key': 'unchanged'}))
        state = gw.load_state()
        self.assertEqual(state['api_key'], 'unchanged')
        self.assertEqual(state['accounts'][0]['type'], 'siwc')
        self.assertEqual(state['accounts'][0]['successes'], 17)
        self.assertEqual(state['accounts'][0]['tokens'], legacy['tokens'])

    def test_login_and_token_forms_for_both_types(self):
        for kind in gw.ACCOUNT_TYPES:
            with self.subTest(kind=kind):
                codex = kind == 'codex'
                pending = gw.login_new(kind)
                url = urlsplit(pending['authorize_url'])
                q = {k: v[0] for k, v in parse_qs(url.query).items()}
                redirect = gw.CODEX_REDIRECT_URI if codex else gw.REDIRECT_URI
                cid = gw.CODEX_CLIENT_ID if codex else 'oaiapp_test'
                self.assertEqual(url.path, '/oauth/authorize' if codex else '/api/accounts/authorize')
                self.assertEqual(q['redirect_uri'], redirect)
                self.assertEqual(q['code_challenge_method'], 'S256')
                self.assertEqual(q['state'], pending['state'])
                if codex:
                    self.assertEqual(q['client_id'], gw.CODEX_CLIENT_ID)
                    self.assertEqual(q['scope'], 'openid email profile offline_access')
                    self.assertEqual(q['prompt'], 'login')
                    self.assertEqual(q['id_token_add_organizations'], 'true')
                    self.assertEqual(q['codex_cli_simplified_flow'], 'true')
                    self.assertNotIn('resource', q)
                else:
                    self.assertEqual(q['client_id'], 'dynamic_agent_client')
                    self.assertEqual(q['resource'], gw.RESOURCE)
                callback = redirect + '?code=mock-code&state=' + q['state']
                if not codex:
                    callback += '&client_id=' + cid
                with patch.object(gw, 'http_req', return_value=(200, {}, json.dumps(tokens()).encode())) as exchange, patch.object(gw, 'fetch_models'):
                    response = gw.login_submit(callback)
                    self.assertEqual(response['account']['type'], kind)
                    self.assertEqual(response['account']['account_id'], 'test-account')
                    self.assertEqual(response['account']['plan'], 'plus')
                    self.assertEqual(exchange.call_args.args, ('POST', gw.CODEX_TOKEN_URL if codex else gw.TOKEN_URL))
                    form = exchange.call_args.kwargs['form']
                    verifier = form.pop('code_verifier')
                    expected = {'grant_type': 'authorization_code', 'client_id': cid,
                                'redirect_uri': redirect, 'code': 'mock-code'}
                    if not codex:
                        expected['resource'] = gw.RESOURCE
                    self.assertEqual(form, expected)
                    self.assertEqual(q['code_challenge'], gw.b64url(hashlib.sha256(verifier.encode()).digest()))
                    with self.assertRaisesRegex(gw.ApiError, 'unknown or expired state'):
                        gw.login_submit(callback)
                    self.assertEqual(exchange.call_count, 1)

    def test_codex_import_uses_identity_not_shared_client_id(self):
        with patch.object(gw, 'fetch_models'):
            for id_ in ('first', 'second'):
                added = gw.import_account({'type': 'codex', 'id': id_, **tokens(id_)})
                self.assertEqual(added['account']['models'], ['gpt-6.2-sol'])
                self.assertEqual(added['account']['models_source'], 'fallback')
            with self.assertRaisesRegex(gw.ApiError, 'already added'):
                gw.import_account({'type': 'codex', **tokens('first')})
            with self.assertRaisesRegex(gw.ApiError, 'ID already exists'):
                gw.import_account({'type': 'codex', 'id': 'first', **tokens('third')})
            with self.assertRaisesRegex(gw.ApiError, 'missing chatgpt_account_id'):
                gw.import_account({'type': 'codex', 'access_token': 'at', 'refresh_token': 'rt'})

    def test_codex_headers_carry_stable_session_id_for_prompt_cache(self):
        codex = gw.new_account(tokens('cache-acct'), 'codex-client', None, account_type='codex')
        siwc = gw.new_account(tokens('siwc-acct'), 'oaiapp_x', None, account_type='siwc')
        h1, h2 = gw.upstream_headers(codex), gw.upstream_headers(codex)
        self.assertEqual(h1['session_id'], h2['session_id'])
        self.assertEqual(h1['session_id'],
                         str(uuid.uuid5(uuid.NAMESPACE_URL, 'siwc-gateway:' + codex['id'])))
        self.assertNotIn('session_id', gw.upstream_headers(siwc))

    def test_refresh_session_ended_queues_relogin(self):
        a = gw.new_account(tokens(), gw.CODEX_CLIENT_ID, account_type='codex')
        body = b'{"error":{"message":"Your session has ended. Please log in again."}}'
        with patch.object(gw, 'http_req', return_value=(401, {}, body)):
            self.assertFalse(gw.refresh_account(a, force=True))
        self.assertEqual(a['status'], 'relogin')
        self.assertFalse(gw.ensure_fresh(a))
        self.assertEqual(gw.RELOGIN_QUEUE.get_nowait(), a['id'])
        self.assertIn('relogin_queued', [e['kind'] for e in gw.load_state()['events']])

    def test_relogin_replaces_tokens_in_place(self):
        a = gw.new_account(tokens('same-id'), gw.CODEX_CLIENT_ID, acct_id='acct9',
                           account_type='codex')
        a['status'] = 'relogin'
        pend = gw.login_new('codex')
        cb = f"http://localhost:1455/auth/callback?code=c1&state={pend['state']}"
        newtok = tokens('same-id')
        newtok['refresh_token'] = 'rotated-rt'
        with patch.object(gw, 'find_relogin_secrets',
                          return_value=('test@example.invalid', 'pw', 'secret', None)), \
             patch.object(gw, 'run_relogin_browser', return_value=cb), \
             patch.object(gw, 'http_req', return_value=(200, {}, json.dumps(newtok).encode())), \
             patch.object(gw, 'fetch_models'):
            gw.repair_account('acct9')
        self.assertEqual(a['status'], 'ok')
        self.assertEqual(a['tokens']['refresh_token'], 'rotated-rt')
        self.assertEqual(a['id'], 'acct9')
        self.assertEqual(len(gw.STATE['accounts']), 1)
        self.assertIn('relogin_ok', [e['kind'] for e in gw.load_state()['events']])

    def test_codex_quota_summary_and_profile(self):
        a = gw.new_account(tokens(), gw.CODEX_CLIENT_ID, account_type='codex')
        wham = {"plan_type": "plus", "rate_limit": {"allowed": True, "limit_reached": False,
                "primary_window": {"used_percent": 12, "limit_window_seconds": 18000,
                                   "reset_at": 1797103496},
                "secondary_window": {"used_percent": 2, "limit_window_seconds": 604800,
                                     "reset_at": 1797662019}},
                "credits": {"balance": "0"},
                "model_usage": {"gpt-6-astra": {"available": True},
                                "gpt-6-sol": {"available": False}}}
        me = {"object": "user", "name": "T T", "country": "US", "region": "California",
              "created": 1796228392, "phone_number": "+18653076016"}

        def get(method, url, **kw):
            return (200, {}, json.dumps(wham if url.endswith('/wham/usage') else me).encode())

        with patch.object(gw, 'http_req', side_effect=get), \
             patch.object(gw, 'ensure_fresh', return_value=True):
            q = gw.probe_quota(a)
        s = q['summary']
        self.assertEqual(s['primary']['used_percent'], 12)
        self.assertEqual(s['primary']['reset_at'], 1797103496)
        self.assertEqual(s['secondary']['used_percent'], 2)
        self.assertEqual(s['models_unavailable'], ['gpt-6-sol'])
        self.assertEqual([m['id'] for m in s['models'] if not m['available']], ['gpt-6-sol'])
        self.assertFalse(s['spend_reached'])
        self.assertEqual(s['profile']['phone'], '+18****6016')
        self.assertEqual(s['profile']['country'], 'US')
        self.assertEqual(gw.acct_summary(a)['quota_summary']['primary']['used_percent'], 12)

    def test_refresh_persists_rotated_token_and_preserves_unrotated(self):
        codex = gw.new_account(tokens(), gw.CODEX_CLIENT_ID, account_type='codex')
        siwc = gw.new_account(tokens(), 'oaiapp_test')
        with patch.object(gw, 'http_req', side_effect=(
                (200, {}, b'{"access_token":"new-codex-at","refresh_token":"new-codex-rt","expires_in":900}'),
                (200, {}, b'{"access_token":"new-siwc-at","expires_in":700}'))) as exchange:
            self.assertTrue(gw.refresh_account(codex, force=True))
            self.assertTrue(gw.refresh_account(siwc, force=True))
        for call, url, cid, extra in (
                (exchange.call_args_list[0], gw.CODEX_TOKEN_URL, gw.CODEX_CLIENT_ID, {'scope': 'openid profile email'}),
                (exchange.call_args_list[1], gw.TOKEN_URL, 'oaiapp_test', {'resource': gw.RESOURCE})):
            self.assertEqual(call.args, ('POST', url))
            self.assertEqual(call.kwargs['form'], {'grant_type': 'refresh_token', 'client_id': cid,
                                                  'refresh_token': 'initial-rt', **extra})
        persisted = gw.load_state()['accounts']
        self.assertEqual(persisted[0]['tokens']['refresh_token'], 'new-codex-rt')
        self.assertEqual(persisted[0]['account_id'], 'test-account')
        self.assertEqual(persisted[1]['tokens']['refresh_token'], 'initial-rt')
        if os.name != 'nt':
            self.assertEqual(self.store.stat().st_mode & 0o777, 0o600)

    def test_stale_401s_share_one_rotating_refresh(self):
        a = gw.new_account(tokens(), gw.CODEX_CLIENT_ID, account_type='codex')
        old = a['tokens']['access_token']
        with patch.object(gw, 'http_req', return_value=(200, {}, b'{"access_token":"new-at","refresh_token":"new-rt"}')) as exchange:
            with ThreadPoolExecutor(max_workers=4) as pool:
                self.assertTrue(all(pool.map(lambda _: gw.refresh_account(a, force=True, stale_token=old), range(8))))
            exchange.assert_called_once()

    def test_codex_empty_catalog_keeps_siwc_fallback(self):
        siwc = gw.new_account(tokens(), 'oaiapp_test')
        siwc['models'] = [{'slug': 'gpt-6.2-sol', 'context_window': 256000}]
        codex = gw.new_account(tokens(), gw.CODEX_CLIENT_ID, account_type='codex')
        with patch.object(gw, 'http_req', return_value=(200, {}, b'{"models":[]}')) as get:
            gw.fetch_models(codex)
            gw.fetch_models(codex)
            self.assertEqual(get.call_count, 1)
            self.assertEqual(get.call_args.args, ('GET', gw.CODEX_API + '/models?client_version=0.50.0'))
            self.assertEqual(get.call_args.kwargs['headers']['chatgpt-account-id'], 'test-account')
        self.assertEqual(gw.acct_summary(codex)['models_source'], 'siwc')
        self.assertEqual(gw.aggregate_catalog([codex, siwc])[0]['context_window'], 256000)

    def test_codex_first_sticky_and_fallback_to_siwc(self):
        first = gw.new_account(tokens(), 'oaiapp_test', acct_id='acct1')
        gw.new_account(tokens(), gw.CODEX_CLIENT_ID, acct_id='acct3', account_type='codex')
        event = {'type': 'response.completed', 'response': {'output': [
            {'type': 'message', 'content': [{'type': 'output_text', 'text': 'ok'}]}]}}
        calls = []
        rate_limited = False

        def get(req, timeout):
            calls.append(req)
            if rate_limited and req.full_url.startswith(gw.CODEX_API):
                raise HTTPError(req.full_url, 429, 'rate limited', {'Retry-After': '20'}, io.BytesIO(b'test 429'))
            return sse_response(event)

        model = 'gpt-6.2-sol'
        payload = {'model': model, 'input': [{'role': 'user', 'content': 'test'}],
                   'store': False, 'stream': True, 'reasoning_effort': 'low'}

        def check_account(expected):
            a, resp = gw.open_upstream(payload)
            self.assertEqual(a['id'], expected)
            self.assertEqual(gw.aggregate_chat(model, resp)['choices'][0]['message']['content'], 'ok')

        stamp = gw.now()
        with patch.object(gw.urllib.request, 'urlopen', side_effect=get), patch.object(gw, 'now', return_value=stamp):
            # Codex wins even though rr_index points at the siwc account.
            check_account('acct3')
            check_account('acct3')
            rate_limited = True
            check_account('acct1')
            self.assertEqual(first['cooldown_until'], 0)
            codex_acct = gw.find_account('acct3')
            self.assertEqual(codex_acct['cooldown_until'], stamp + 20)
            self.assertEqual(gw.load_state()['rr_index'], 0)
            # While codex cools, siwc stays sticky.
            check_account('acct1')
            # Recovered codex takes traffic back: cache lives there.
            rate_limited = False
            codex_acct['cooldown_until'] = 0
            check_account('acct3')

        self.assertEqual(len(calls), 6)
        for req, codex in zip(calls, (True, True, True, False, False, True)):
            self.assertEqual(req.full_url, (gw.CODEX_API if codex else gw.API_BASE) + '/responses')
            headers = {k.lower(): v for k, v in req.header_items()}
            self.assertEqual(headers.get('chatgpt-account-id'), 'test-account' if codex else None)
            self.assertEqual(headers.get('user-agent'), 'codex_cli_rs/0.50.0' if codex else None)
            self.assertEqual(headers.get('originator'), 'codex_cli_rs' if codex else None)
            self.assertEqual(bool(headers.get('session_id')), codex)
            self.assertEqual(json.loads(req.data)['reasoning'], {'effort': 'low'})
            self.assertNotIn('reasoning_effort', json.loads(req.data))

    def test_late_failure_and_removing_another_account_keep_the_preferred_one(self):
        first, second, third = [gw.new_account(tokens(), f'oaiapp_test{i}') for i in range(3)]
        gw.STATE['rr_index'] = 2
        gw.note_failure(first)
        self.assertEqual(first['failures'], 1)
        self.assertEqual(gw.STATE['rr_index'], 2)

        gw.remove_account(first['id'])
        self.assertIs(gw.STATE['accounts'][gw.STATE['rr_index']], third)
        gw.remove_account(third['id'])
        self.assertIs(gw.STATE['accounts'][gw.STATE['rr_index']], second)

    def test_nonstream_quota_error_cools_account_without_replaying_request(self):
        first = gw.new_account(tokens(), 'oaiapp_first')
        backup = gw.new_account(tokens(), 'oaiapp_backup')
        cases = (
            (gw.Handler.handle_chat, {'model': 'test', 'messages': [{'role': 'user', 'content': 'test'}]}),
            (gw.Handler.handle_responses, {'model': 'test', 'input': 'test'}),
        )
        stamp = gw.now()
        message = 'Subscription Sharing usage limit reached'
        event = {'type': 'response.failed', 'response': {'error': {'message': message}}}
        for handle, body in cases:
            with self.subTest(endpoint=handle.__name__), patch.object(gw, 'now', return_value=stamp):
                gw.STATE['rr_index'] = 0
                first['cooldown_until'] = 0
                with patch.object(gw.urllib.request, 'urlopen', return_value=sse_response(event)) as get:
                    with self.assertRaisesRegex(gw.ApiError, message):
                        handle(CaptureHandler(), body)
                    get.assert_called_once()
                self.assertEqual(first['cooldown_until'], stamp + 600)
                self.assertEqual(first['last_error'], message)
                self.assertEqual(gw.load_state()['rr_index'], 1)
                with patch.object(gw.urllib.request, 'urlopen', return_value=sse_response()):
                    a, resp = gw.open_upstream({'model': 'test'})
                    resp.close()
                self.assertIs(a, backup)

    def test_stream_chat_finish_reason_matches_outcome(self):
        gw.new_account(tokens(), 'oaiapp_backup')
        cases = (
            ([{'type': 'response.completed', 'response': {'status': 'completed', 'output': []}}], 'stop', 0),
            ([{'type': 'response.incomplete', 'response': {'status': 'incomplete', 'output': []}}], 'length', 0),
            ([{'type': 'response.failed', 'response': {'error': {'message': 'boom'}}}], 'error', 0),
            ([{'type': 'error', 'error': {'message': 'usage limit reached'}}], 'error', 600),
            ([{'type': 'response.output_text.delta', 'delta': 'partial'}], 'error', 0),
        )
        stamp = gw.now()
        for i, (events, finish, cooldown) in enumerate(cases, 1):
            with self.subTest(case=i, finish=finish), patch.object(gw, 'now', return_value=stamp):
                acct = gw.new_account(tokens(), f'oaiapp_test{i}')
                gw.STATE['rr_index'] = i
                handler = CaptureHandler()
                gw.stream_chat(handler, 'gpt-6.2-sol', sse_response(*events), True, acct)
                self.assertEqual(handler.frames[-1]['choices'][0]['finish_reason'], finish)
                ok = finish != 'error'
                self.assertEqual(acct['successes'], 1 if ok else 0)
                self.assertEqual(acct['failures'], 0 if ok else 1)
                self.assertEqual(acct['cooldown_until'], stamp + cooldown if cooldown else 0)
                self.assertEqual(gw.load_state()['rr_index'], i if ok else 0)


if __name__ == '__main__':
    unittest.main()
