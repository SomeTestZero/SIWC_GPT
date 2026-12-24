#!/usr/bin/env python3
"""Offline Codex CLI -> gateway -> mock Responses WebSocket upstream.

Run `python -B tools/siwc_codex_verify.py` with requirements-ws.txt installed
and Codex CLI (tested with 0.180.0) on PATH. No real account or API needed.
"""
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from test_siwc_ws import LoopbackHandler, fixture, gw, transport


PROMPT = 'Check the clock and reply OK.'


def invoke(root, *args):
    # Don't inherit user credentials, configuration, a daemon, or proxy settings.
    env = {k: os.environ[k] for k in ('PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT') if k in os.environ}
    env.update(dict.fromkeys(('CODEX_HOME', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA'), str(root)))
    env.update(dict.fromkeys(('TMP', 'TEMP', 'TMPDIR'), str(root / 'tmp')))
    env.update(SIWC_TEST_KEY='test', HTTP_PROXY='http://127.0.0.1:1', HTTPS_PROXY='http://127.0.0.1:1',
               NO_PROXY='127.0.0.1')
    return subprocess.run([shutil.which('codex'), '--no-daemon', *args], cwd=root / 'work', env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, encoding='utf-8', timeout=30)


def configure(root, port):
    (root / 'tmp').mkdir()
    (root / 'work').mkdir()
    catalog = root / 'models.json'
    result = invoke(root, 'debug', 'models', '--bundled')
    result.check_returncode()
    catalog.write_text(result.stdout, encoding='utf-8')
    (root / 'config.toml').write_text(f'''\
model_provider = "fixture"
model = "{transport.MODEL}"
model_catalog_json = {json.dumps(str(catalog), ensure_ascii=False)}
check_for_update_on_startup = false
[analytics]
enabled = false
[model_providers.fixture]
name = "fixture"
base_url = "http://127.0.0.1:{port}/v1"
wire_api = "responses"
env_key = "SIWC_TEST_KEY"
supports_websockets = true
request_max_retries = 0
stream_max_retries = 0
http_headers = {{ "X-SIWC-Upstream" = "codex" }}
''', encoding='utf-8')


def responses(rid, item=None):
    yield {'type': 'response.created', 'response': {'id': rid, 'status': 'in_progress'}}
    if item:
        for stage in ('added', 'done'):
            yield {'type': 'response.output_item.' + stage, 'output_index': 0, 'item': item}
    usage = {'input_tokens': 2, 'output_tokens': 0, 'total_tokens': 2}
    if item:
        usage = {'input_tokens': 1200, 'output_tokens': 3, 'total_tokens': 1203}
    yield {'type': 'response.completed', 'response': {
        'id': rid, 'status': 'completed', 'output': [item] if item else [], 'usage': usage}}


class CodexWebSocketTest(unittest.TestCase):
    @patch.object(gw, 'http_req', side_effect=AssertionError('no live catalog or account requests'))
    def test_code_mode_clock(self, http):
        for effort in ('low', 'max', 'persistent'):
            with self.subTest(effort=effort), tempfile.TemporaryDirectory() as folder, fixture() as (port, mock, _):
                root = Path(folder)
                configure(root, port)
                # After the prewarm and Code Mode call the fixture answers OK.
                mock.events[1] = responses('warm')
                mock.events[2] = responses('resp_clock', {
                    'type': 'custom_tool_call', 'name': 'exec', 'namespace': 'functions', 'id': 'ctc_clock',
                    'call_id': 'call_clock', 'status': 'completed', 'input': 'text(await tools.clock__curr_time({}))'})
                with patch.object(LoopbackHandler, 'do_POST', autospec=True,
                                  side_effect=lambda handler: handler.send_error(400)) as post:
                    result = invoke(root, 'exec', '--strict-config', '--skip-git-repo-check', '--sandbox', 'read-only',
                                    '--web-search', 'disabled', '--effort', effort, PROMPT)
                post.assert_not_called()
                http.assert_not_called()
                self.assertEqual(result.returncode, 0, 'codex exec failed')
                self.assertEqual(result.stdout.strip(), 'OK')
                self.assertFalse(mock.errors)
                self.assertEqual(len(mock.connections), 1)
                self.assertEqual(mock.connections[0][0], gw.CODEX_API)
                self.assertEqual(len(mock.requests), 3)
                warm, full, delta = mock.requests
                self.assertIs(warm.get('generate'), False)
                self.assertFalse(warm['input'])
                self.assertEqual(full['previous_response_id'], 'warm')
                self.assertTrue(any(PROMPT in str(t) for t in full['input'] if t.get('role') == 'user'))
                self.assertEqual(delta['previous_response_id'], 'resp_clock')
                expected = 'disabled' if effort == 'persistent' else effort
                for req in mock.requests:
                    self.assertEqual(req['reasoning']['effort'], expected)
                clock = 'x-codex-ws-stream-request-start-ms'
                self.assertNotEqual(full['client_metadata'][clock], delta['client_metadata'][clock])
                self.assertEqual(len(delta['input']), 1, 'expected just a tool result, not a replay')
                output = delta['input'][0]
                self.assertEqual(output['type'], 'custom_tool_call_output')
                self.assertEqual(output['call_id'], 'call_clock')
                stamp = json.loads(output['output'][-1]['text'])['current_time']
                datetime.strptime(stamp, '%Y-%m-%d %H:%M:%S UTC')
                print(f'{effort}: OK, one WS, warmup/full/clock delta bytes: {[size for size, _ in mock.wire]}')


if __name__ == '__main__':
    if not shutil.which('codex'):
        sys.exit('Codex CLI required on PATH')
    unittest.main()
