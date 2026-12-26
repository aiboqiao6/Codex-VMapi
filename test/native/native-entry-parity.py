"""Differential fake-upstream tests for the exec-native research interface.

Requires a Linux namespace with only loopback. Never loads deployment accounts.
Compares an official release, the candidate's untouched exec path, and its
native JSONL path, using identical fake auth/config/workspace and TLS server.
"""
import argparse
import base64
import datetime
import difflib
import importlib.util
import json
import os
from pathlib import Path
import queue
import re
import shutil
import socket
import ssl
import subprocess
import tempfile
import threading
import time


ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('fixture', ROOT / 'test/native/official-app-server.py')
fixture = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(fixture)


class Handler(fixture.Handler):
    def do_GET(self):
        blocked = self.server.mode == 'blocked'
        self.server.tls.append({'version': self.connection.version(), 'cipher': self.connection.cipher()[0],
                                'alpn': self.connection.selected_alpn_protocol()})
        try:
            return super().do_GET()
        except (BrokenPipeError, ConnectionResetError, ssl.SSLEOFError):
            if not blocked: raise
        finally:
            if blocked: self.server.sample_finished.set()

    def do_POST(self):
        blocked = self.server.mode == 'blocked'
        self.server.tls.append({'version': self.connection.version(), 'cipher': self.connection.cipher()[0],
                                'alpn': self.connection.selected_alpn_protocol()})
        if 'responses' in self.path and self.server.reject_inference_count:
            self.server.reject_inference_count -= 1
            raw = self.rfile.read(int(self.headers.get('content-length', '0')))
            if self.headers.get('content-encoding') == 'zstd': raw = fixture.decompress(raw)
            self.server.records.append({'path': self.path, 'body': json.loads(raw), 'headers': dict(self.headers)})
            return self.respond({'error': {'code': 'invalid_token', 'message': 'offline fixture expired token'}}, 401)
        try:
            return super().do_POST()
        except (BrokenPipeError, ConnectionResetError, ssl.SSLEOFError):
            if not blocked: raise
        finally:
            if blocked: self.server.sample_finished.set()

    def events(self):
        if self.server.mode == 'blocked':
            self.server.sample_entered.set()
            self.server.release_sample.wait(timeout=10)
        return super().events()


class Native:
    def __init__(self, binary, home, workspace, env, resume=None):
        self.frames = []; self.errors = []; self.received = queue.Queue()
        self.process = subprocess.Popen([binary, '--native-messages', '--skip-git-repo-check',
            '--sandbox', 'read-only', '--model', 'gpt-6.1-sol', '--cd', str(workspace),
            *(['resume', resume] if resume else [])],
            cwd=workspace, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, bufsize=1)
        def output():
            for line in self.process.stdout:
                try:
                    value = json.loads(line); self.frames.append(value); self.received.put(value)
                except ValueError:
                    self.received.put({'type': 'invalid_json'})
        def errors():
            for line in self.process.stderr:
                self.errors.append(line)
                self.errors[:] = self.errors[-30:]
        threading.Thread(target=output, daemon=True).start()
        threading.Thread(target=errors, daemon=True).start()
        self.ready = self.wait(lambda f: f.get('type') == 'host_ready')

    def send(self, value):
        self.process.stdin.write(json.dumps(value) + '\n'); self.process.stdin.flush()

    def wait(self, predicate, timeout=40):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                value = self.received.get(timeout=max(.01, deadline - time.monotonic()))
            except queue.Empty:
                break
            if predicate(value):
                return value
            if value.get('type') in ['job_error', 'job_rejected', 'invalid_json']:
                raise AssertionError(json.dumps(value) + '\n' + ''.join(self.errors)[-1000:])
        raise TimeoutError('native frame timeout; tail=' + json.dumps(self.frames[-5:]) + ''.join(self.errors)[-1000:])

    def start(self, job_id, text, **extra):
        self.send({'type': 'job_start', 'job_id': job_id, 'request': {
            'input': [{'type': 'text', 'text': text, 'text_elements': []}], **extra}})

    def close(self):
        if self.process.poll() is None:
            self.send({'type': 'shutdown'})
            try:
                self.process.wait(timeout=15)
            except subprocess.TimeoutExpired:
                self.process.kill(); self.process.wait(timeout=5)
                raise AssertionError('native shutdown failed')
        assert self.process.returncode == 0, ''.join(self.errors)[-2000:]


UUID = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.I)
VOLATILE = {'turn_started_at_unix_ms', 'create_time', 'timestamp', 'event_timestamp', 'duration_ms',
            'elapsed_ms', 'latency_ms', 'ttft_ms', 'time_to_first_token_ms', 'created_at', 'started_at',
            'completed_at', 'before_first_sampling_ms', 'after_last_sampling_ms', 'sampling_ms',
            'between_sampling_overhead_ms', 'compaction_ms', 'tool_call_ms', 'tool_execution_ms',
            'x-codex-ws-stream-request-start-ms'}


def canonical(value, key=''):
    if key in VOLATILE:
        return '<time>'
    if isinstance(value, dict):
        return {k: canonical(v, k) for k, v in sorted(value.items())
                if k.lower() not in ['authorization', 'cookie', 'content-length']}
    if isinstance(value, list):
        return [canonical(v) for v in value]
    if isinstance(value, str):
        if key == 'sec-websocket-key':
            assert len(base64.b64decode(value, validate=True)) == 16, 'invalid WebSocket handshake nonce'
            return '<websocket-16-byte-nonce>'
        if key == 'x-codex-turn-metadata':
            return canonical(json.loads(value))
        return UUID.sub(lambda m: '<uuid-v' + m.group()[14] + '>', value)
    return value


def comparisons(records):
    # Preserve all model-visible content, header values, metadata keys, tools,
    # compression markers and routing. Only UUID/time values and compressed
    # content length are normalized. UUID relationship checks are separate.
    rows = [r for r in records if 'responses' in r['path'] and r['body'] and r['body'].get('generate') is not False]
    assert rows, 'no inference captured'
    for row in rows:
        h = {k.lower(): v for k, v in row['headers'].items()}
        assert h['originator'] == 'codex_exec', h
        assert 'vm2api' not in h['user-agent'].lower()
        meta = json.loads(row['body']['client_metadata']['x-codex-turn-metadata'])
        assert meta['thread_source'] == 'user' and meta['turn_trigger'] == 'exec'
        assert meta['root_turn_id'] == meta['turn_id'] and meta['session_id'] == meta['thread_id']
        assert meta['installation_id'] == '11111111-1111-4111-8111-111111111111'
        assert row['body']['client_metadata']['thread_id'] == meta['thread_id']
        assert row['body']['client_metadata']['turn_id'] == meta['turn_id']
    return canonical([{**r, 'headers': {k.lower(): v for k, v in r['headers'].items()}} for r in rows])


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--official', required=True); parser.add_argument('--candidate', required=True)
    parser.add_argument('--models', type=Path, required=True); parser.add_argument('--tls-dir', type=Path, required=True)
    parser.add_argument('--transport', choices=['https', 'wss'], default='https')
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    assert {name for _, name in socket.if_nameindex()} == {'lo'}, 'run inside unshare --net with only lo enabled'
    args.output.mkdir(parents=True, exist_ok=True)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(args.tls_dir / 'localhost.crt', args.tls_dir / 'localhost.key')
    tls.set_alpn_protocols(['http/1.1'])
    server = fixture.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    server.origin = 'https://127.0.0.1:' + str(server.server_port)
    server.models = json.loads(args.models.read_text()); server.records = []; server.samples = 0; server.mode = 'text'; server.tls = []
    server.reject_inference_count = 0; server.sample_entered = threading.Event(); server.release_sample = threading.Event()
    server.sample_finished = threading.Event()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    with tempfile.TemporaryDirectory(prefix='exec-native-parity-') as directory:
        root = Path(directory); home = root / 'account'; workspace = root / 'workspace'; workspace.mkdir()
        identity = fixture.jwt({'email': 'fake@invalid.test', 'https://api.openai.com/auth': {
            'chatgpt_account_id': 'acct-fake', 'chatgpt_plan_type': 'plus', 'chatgpt_user_id': 'user-fake'}})
        access = fixture.jwt({'exp': int(time.time()) + 3600, 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-fake'}})
        server.tokens = {'access_token': access, 'refresh_token': 'rotated-fake', 'id_token': identity, 'expires_in': 3600}
        auth = {'auth_mode': 'chatgpt', 'OPENAI_API_KEY': None, 'tokens': {
            'id_token': identity, 'access_token': access, 'refresh_token': 'fake-refresh', 'account_id': 'acct-fake'},
            'last_refresh': datetime.datetime.now(datetime.timezone.utc).isoformat()}
        config = 'model_provider="offline"\nmodel_reasoning_effort="high"\nchatgpt_base_url=' + json.dumps(server.origin + '/backend-api') + \
            '\ncli_auth_credentials_store="file"\n[features]\napps=false\nplugins=false\nmulti_agent=false\nmulti_agent_v2=false\n' + \
            '[model_providers.offline]\nname="OpenAI"\nbase_url=' + json.dumps(server.origin + '/backend-api/codex') + \
            '\nwire_api="responses"\nrequires_openai_auth=true\nsupports_websockets=' + str(args.transport == 'wss').lower() + '\n'
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('CODEX_', 'OPENAI_', 'KIN_', 'VM2API_'))
               and k.upper() not in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']}
        env.update({'CODEX_HOME': str(home), 'CODEX_CA_CERTIFICATE': str(args.tls_dir / 'ca.crt'),
                    'CODEX_REFRESH_TOKEN_URL_OVERRIDE': server.origin + '/backend-api/oauth/token'})
        results = {}; captures = {}
        def reset(mode='text'):
            if home.exists(): shutil.rmtree(home)
            home.mkdir(); (home / 'auth.json').write_text(json.dumps(auth)); (home / 'config.toml').write_text(config)
            (home / 'installation_id').write_text('11111111-1111-4111-8111-111111111111\n')
            server.records.clear(); server.tls.clear(); server.samples = 0; server.mode = mode
            server.reject_inference_count = 0; server.sample_entered.clear(); server.release_sample.clear()
            server.sample_finished.clear()
        def save(name, extra):
            captured = json.loads(json.dumps(server.records))
            captures[name] = captured
            safe = [{**r, 'headers': {k: v for k, v in r['headers'].items() if k.lower() not in ['authorization', 'cookie']}} for r in captured]
            (args.output / (name + '.json')).write_text(json.dumps({'records': safe, 'tls': server.tls, **extra}, indent=2))
        try:
            for name, binary, prefix in [('official', args.official, ['exec']), ('official-repeat', args.official, ['exec']),
                                          ('candidate-default', args.candidate, [])]:
                reset()
                run = subprocess.run([binary, *prefix, '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
                    '--model', 'gpt-6.1-sol', '--cd', str(workspace), 'Say hello.'], cwd=workspace, env=env,
                    stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=70)
                save(name, {'exit': run.returncode, 'stdout': run.stdout, 'stderr': run.stderr[-3000:]})
                assert run.returncode == 0, run.stderr[-3000:]
                assert server.samples == 1
            reset()
            native = Native(args.candidate, home, workspace, env)
            native.send({'type': 'ping', 'nonce': 'test'}); native.wait(lambda f: f.get('type') == 'pong')
            native.start('text', 'Say hello.')
            native.wait(lambda f: f.get('type') == 'job_done'); native.close()
            save('candidate-native', {'frames': native.frames})
            assert server.samples == 1
            expected = comparisons(captures['official'])
            results['official-repeat-wire-equal'] = expected == comparisons(captures['official-repeat'])
            for name in ['official-repeat', 'candidate-default', 'candidate-native']:
                actual = comparisons(captures[name]); match = expected == actual
                diff = list(difflib.unified_diff(json.dumps(expected, indent=2).splitlines(), json.dumps(actual, indent=2).splitlines(),
                    fromfile='official', tofile=name))
                (args.output / (name + '-diff.txt')).write_text('\n'.join(diff) + '\n')
                results[name + '-wire-equal'] = match
            # Initialization, account routing/settings/model discovery and
            # genuine analytics are compared too; remaining differences stay
            # in a separate diff and cannot be called full parity.
            def lifecycle(rows):
                normalized = canonical([{**r, 'headers': {k.lower(): v for k, v in r['headers'].items()}} for r in rows])
                return sorted(normalized, key=lambda value: json.dumps(value, sort_keys=True))
            expected_lifecycle = lifecycle(captures['official'])
            for name in ['official-repeat', 'candidate-default', 'candidate-native']:
                actual_lifecycle = lifecycle(captures[name])
                results[name + '-lifecycle-equal'] = expected_lifecycle == actual_lifecycle
                (args.output / (name + '-lifecycle-diff.txt')).write_text('\n'.join(difflib.unified_diff(
                    json.dumps(expected_lifecycle, indent=2).splitlines(), json.dumps(actual_lifecycle, indent=2).splitlines())) + '\n')
            # Native tool continuation stays within the official running turn.
            reset('nested')
            native = Native(args.candidate, home, workspace, env)
            native.start('tool', 'Call echo.', tools=[{'type': 'function', 'name': 'echo', 'description': 'Echo text.',
                'inputSchema': {'type': 'object', 'properties': {'text': {'type': 'string'}}, 'required': ['text'], 'additionalProperties': False}}])
            call = native.wait(lambda f: f.get('type') == 'tool_call')
            assert call['params']['tool'] == 'echo' and call['params']['arguments'] == {'text': 'TOOL_OK'}
            assert server.samples == 1, 'client sampled again while waiting for the external tool'
            native.send({'type': 'tool_result', 'job_id': 'wrong-job', 'request_id': call['request_id'],
                         'result': {'success': True, 'contentItems': [{'type': 'inputText', 'text': 'TOOL_OK'}]}})
            native.wait(lambda f: f.get('type') == 'protocol_error' and f.get('code') == 'unknown_tool_call')
            native.send({'type': 'tool_result', 'job_id': 'tool', 'request_id': call['request_id'],
                         'result': {'success': True, 'contentItems': [{'type': 'inputText', 'text': 'TOOL_OK'}]}})
            done = native.wait(lambda f: f.get('type') == 'job_done')
            native.start('second-turn', 'Again.', thread_id=done['thread_id'])
            native.wait(lambda f: f.get('type') == 'job_done' and f.get('job_id') == 'second-turn')
            native.close(); save('native-tools', {'frames': native.frames})
            assert server.samples == 3
            results['external-tool-roundtrip-and-second-turn'] = True
            reset()
            native = Native(args.candidate, home, workspace, env)
            opaque = {'type': 'reasoning', 'encrypted_content': 'fake-opaque-reasoning', 'summary': []}
            native.start('history', 'Follow up.', history=[{'type': 'message', 'role': 'user', 'content': [{'type': 'input_text', 'text': 'Previous.'}]}, opaque])
            native.wait(lambda f: f.get('type') == 'job_done'); native.close()
            save('native-history', {'frames': native.frames})
            wire = next(r['body'] for r in server.records if 'responses' in r['path'] and r['body'] and r['body'].get('generate') is not False)
            assert any(i.get('encrypted_content') == opaque['encrypted_content'] for i in wire['input'])
            assert sum(i.get('type') == 'additional_tools' for i in wire['input']) <= 1
            results['opaque-history-preserved-without-duplicate-tool-prefix'] = True
            # Invalid fields and cross-session resumes must not start inference.
            reset(); native = Native(args.candidate, home, workspace, env)
            native.send({'type': 'job_start', 'job_id': 'bad', 'request': {'input': [{'type': 'text', 'text': 'hi'}], 'tool_choice': 'required'}})
            native.wait(lambda f: f.get('type') == 'protocol_error')
            native.start('unknown', 'hi', thread_id='unknown-thread')
            native.wait(lambda f: f.get('type') == 'job_error')
            assert server.samples == 0
            native.close(); save('native-invalid', {'frames': native.frames})
            results['invalid-input-no-inference'] = True
            # Concurrent independent threads retain task ownership.
            reset(); native = Native(args.candidate, home, workspace, env)
            native.start('parallel-a', 'A.'); native.start('parallel-b', 'B.')
            completed = set()
            while len(completed) < 2:
                completed.add(native.wait(lambda f: f.get('type') == 'job_done')['job_id'])
            assert completed == {'parallel-a', 'parallel-b'}
            native.close(); save('native-concurrent', {'frames': native.frames})
            assert server.samples == 2
            results['concurrent-thread-isolation'] = True
            reset('blocked'); native = Native(args.candidate, home, workspace, env)
            native.start('cancel-me', 'Wait.')
            assert server.sample_entered.wait(timeout=20)
            native.send({'type': 'cancel', 'job_id': 'cancel-me'})
            native.wait(lambda f: f.get('type') == 'cancel_ack' and f.get('job_id') == 'cancel-me')
            server.release_sample.set(); native.close(); save('native-cancel', {'frames': native.frames})
            if args.transport == 'https':
                assert server.sample_finished.wait(timeout=10)
            assert not any(f.get('type') == 'job_done' for f in native.frames)
            results['cancel-ack-after-official-interrupt'] = True
            if args.transport == 'https':
                for name in ['official-refresh', 'native-refresh']:
                    # Official recovery first reloads disk credentials; a second
                    # 401 is needed to exercise its refresh-token step.
                    reset(); server.reject_inference_count = 2
                    if name == 'official-refresh':
                        run = subprocess.run([args.official, 'exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
                            '--model', 'gpt-6.1-sol', '--cd', str(workspace), 'Say hello.'], cwd=workspace, env=env,
                            stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=70)
                        assert run.returncode == 0, run.stderr[-2000:]
                        save(name, {'exit': run.returncode})
                    else:
                        native = Native(args.candidate, home, workspace, env)
                        native.start('refresh', 'Say hello.'); native.wait(lambda f: f.get('type') == 'job_done')
                        native.close(); save(name, {'frames': native.frames})
                    assert any('oauth/token' in r['path'] for r in server.records), 'official auth recovery did not refresh'
                    assert json.loads((home / 'auth.json').read_text())['tokens']['refresh_token'] == 'rotated-fake'
                results['official-401-refresh-wire-equal'] = comparisons(captures['official-refresh']) == comparisons(captures['native-refresh'])
            results['transport'] = args.transport
            results['normalizations'] = ['UUID values, checked relationships separately', 'explicit clock/duration keys',
                'compressed Content-Length', 'validated 16-byte WebSocket handshake nonce']
            (args.output / 'summary.json').write_text(json.dumps(results, indent=2) + '\n')
            print(json.dumps(results, indent=2))
            if not all(value for key, value in results.items() if key.endswith('-wire-equal')):
                raise SystemExit('Upstream differences remain; see saved diffs')
        finally:
            server.release_sample.set()
            if 'native' in locals() and native.process.poll() is None:
                save('failure', {'frames': native.frames, 'stderr': ''.join(native.errors)[-3000:]})
                native.close()
            server.shutdown(); server.server_close()


if __name__ == '__main__':
    main()
