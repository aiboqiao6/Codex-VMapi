"""Unmodified official executable integration. Requires a Linux namespace containing only lo.

All auth is generated here. Run with --binary from the official package and
--models pointing to the pinned upstream models-manager/models.json.
"""
import argparse
import base64
import ctypes
import ctypes.util
import datetime
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import socket
import socketserver
import select
import struct
import ssl
import subprocess
import tempfile
import threading
import time


def jwt(payload):
    enc = lambda obj: base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip('=')
    return enc({'alg': 'none'}) + '.' + enc(payload) + '.fake'


def decompress(data):
    lib = ctypes.CDLL(ctypes.util.find_library('zstd'))
    lib.ZSTD_decompress.argtypes = [ctypes.c_void_p, ctypes.c_size_t, ctypes.c_void_p, ctypes.c_size_t]
    lib.ZSTD_decompress.restype = ctypes.c_size_t
    lib.ZSTD_isError.argtypes = [ctypes.c_size_t]
    out = ctypes.create_string_buffer(32 * 1024 * 1024)
    size = lib.ZSTD_decompress(out, len(out), ctypes.create_string_buffer(data), len(data))
    if lib.ZSTD_isError(size):
        raise ValueError('invalid compressed fixture request')
    return out.raw[:size]


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def respond(self, value, status=200):
        data = json.dumps(value).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json')
        self.send_header('content-length', str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.headers.get('Upgrade', '').lower() == 'websocket':
            return self.websocket()
        self.server.records.append({'path': self.path, 'body': None, 'headers': dict(self.headers)})
        if self.path.endswith('/accounts/check'):
            return self.respond({'accounts': [{'id': 'acct-fake', 'workspace_backend_origin': self.server.origin,
                'account_routing_override': 'NO_CONSTRAINT', 'plan_type': 'plus'}], 'default_account_id': 'acct-fake'})
        if self.path.endswith('/settings/user'):
            return self.respond({'commit_attribution_enabled': False})
        if 'models' in self.path:
            return self.respond(self.server.models)
        if 'reset-credits' in self.path:
            return self.respond({'available_count': 1, 'credits': [{'id': 'credit-1', 'status': 'available',
                'reset_type': 'codex_rate_limits', 'granted_at': '2026-01-01T00:00:00Z', 'expires_at': '2030-01-01T00:00:00Z'}]})
        if 'usage' in self.path:
            return self.respond({'plan_type': 'plus', 'rate_limit': {'allowed': True, 'limit_reached': False,
                'primary_window': {'used_percent': 23, 'limit_window_seconds': 18000, 'reset_at': int(time.time()) + 100, 'reset_after_seconds': 100}},
                'rate_limit_reset_credits': {'available_count': 1}})
        return self.respond({'error': 'unknown'}, 404)

    def do_POST(self):
        raw = self.rfile.read(int(self.headers.get('content-length', '0')))
        if self.headers.get('content-encoding') == 'zstd':
            raw = decompress(raw)
        body = json.loads(raw or b'{}')
        self.server.records.append({'path': self.path, 'body': body, 'headers': dict(self.headers)})
        if 'oauth/token' in self.path:
            return self.respond(self.server.tokens)
        if 'reset-credits/consume' in self.path:
            return self.respond({'code': 'reset', 'windows_reset': 1})
        if 'analytics-events' in self.path:
            return self.respond({})
        if 'responses' not in self.path:
            return self.respond({'error': 'unknown'}, 404)
        if getattr(self.server, 'reject_client_item_ids', False) and any(
                str(item.get('id', '')).startswith('client-replay-') for item in body.get('input', [])):
            return self.respond({'error': {'type': 'invalid_request_error', 'code': 'unsupported_parameter',
                                 'param': 'input', 'message': 'This request does not support user-supplied input item IDs.'}}, 400)
        events = self.events()
        self.send_response(200); self.send_header('content-type', 'text/event-stream'); self.end_headers()
        for event in events:
            self.wfile.write(('data: ' + json.dumps(event) + '\n\n').encode()); self.wfile.flush()

    def events(self):
        # A local verifier models the upstream binding invariant. This is not
        # real provider encryption and does not claim to decrypt opaque tokens.
        if getattr(self.server, 'bound_reasoning', None):
            body = next((r['body'] for r in reversed(self.server.records) if 'responses' in r['path'] and r.get('body')), {})
            for item in body.get('input', []):
                encrypted = item.get('encrypted_content')
                expected_id = self.server.reasoning_bindings.get(encrypted)
                if expected_id and item.get('id') != expected_id:
                    self.server.binding_errors += 1
                    return [{'type': 'error', 'status': 400, 'error': {'type': 'invalid_request_error',
                             'code': 'invalid_encrypted_content', 'param': None,
                             'message': 'Encrypted content item_id did not match the target item id.'}}]
        self.server.samples += 1
        if self.server.mode == 'client-nested' and self.server.samples == 1:
            def code_name(call):
                namespace, name = call.get('namespace'), call['name']
                return name if not namespace else namespace + ('' if namespace.endswith('_') or name.startswith('_') else '__') + name
            code = '\n'.join('text(await tools[' + json.dumps(code_name(call)) + '](' + call['arguments'] + '));' for call in self.server.client_calls)
            output = {'type': 'custom_tool_call', 'id': 'exec-test', 'call_id': 'exec-test-call', 'name': 'exec', 'input': code}
        elif self.server.mode == 'client-tools' and self.server.samples == 1:
            events = [{'type': 'response.created', 'response': {'id': 'resp-1'}}]
            output = self.server.client_calls
            if getattr(self.server, 'session_cache_audit', False):
                reasoning = self.server.bound_reasoning[1] if getattr(self.server, 'bound_reasoning', None) else {'type': 'reasoning', 'id': 'offline-reasoning', 'summary': [], 'encrypted_content': 'OFFLINE_OPAQUE_REASONING'}
                output = [reasoning] + output
            for index, item in enumerate(output):
                events.append({'type': 'response.output_item.added', 'output_index': index, 'item': item})
                events.append({'type': 'response.output_item.done', 'output_index': index, 'item': item})
            events.append({'type': 'response.completed', 'response': {'id': 'resp-1', 'output': output,
                          'usage': {'input_tokens': 5, 'output_tokens': 2, 'total_tokens': 7}}})
            return events
        elif self.server.mode == 'nested' and self.server.samples == 1:
            output = {'type': 'custom_tool_call', 'id': 'exec-test', 'call_id': 'exec-test-call', 'name': 'exec',
                      'input': 'const r = await tools.echo({text:"TOOL_OK"}); text(r)'}
            if self.server.probe_local_executor:
                # A relay must route caller tools back to the caller. New official
                # clients can register native shell tools even with environments=[].
                output['input'] = ('if (typeof tools.exec_command === "function") { '
                    'text(await tools.exec_command({cmd:"printf WRONG_EXECUTOR",login:false})); '
                    '} else { text(await tools.echo({text:"TOOL_OK"})); }')
        elif self.server.mode == 'tools' and self.server.samples == 1:
            output = {'type': 'function_call', 'id': 'fc-test', 'call_id': 'call-test', 'name': 'client_only',
                      'namespace': 'client_functions', 'arguments': '{"input":"do not execute this"}'}
        else:
            output = {'type': 'message', 'id': 'msg-' + str(self.server.samples), 'role': 'assistant',
                      'content': [{'type': 'output_text', 'text': 'official-ok'}]}
        response_id = 'resp-' + str(self.server.samples)
        events = [{'type': 'response.created', 'response': {'id': response_id}},
            {'type': 'response.output_item.added', 'output_index': 0, 'item': {**output, 'content': []} if output['type'] == 'message' else output}]
        if output['type'] == 'message':
            events.append({'type': 'response.output_text.delta', 'item_id': output['id'], 'output_index': 0, 'content_index': 0, 'delta': 'official-ok'})
        events.extend([{'type': 'response.output_item.done', 'output_index': 0, 'item': output},
            {'type': 'response.completed', 'response': {'id': response_id, 'output': [output],
             'usage': {'input_tokens': 5, 'output_tokens': 2, 'total_tokens': 7}}}])
        return events

    def websocket(self):
        accept = base64.b64encode(hashlib.sha1((self.headers['Sec-WebSocket-Key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode()
        self.protocol_version = 'HTTP/1.1'
        self.send_response(101); self.send_header('Upgrade', 'websocket'); self.send_header('Connection', 'Upgrade')
        self.send_header('Sec-WebSocket-Accept', accept); self.end_headers()
        while True:
            header = self.rfile.read(2)
            if len(header) != 2 or header[0] & 15 == 8:
                return
            length = header[1] & 127
            if length == 126:
                length = struct.unpack('!H', self.rfile.read(2))[0]
            elif length == 127:
                length = struct.unpack('!Q', self.rfile.read(8))[0]
            mask = self.rfile.read(4) if header[1] & 128 else None
            raw = self.rfile.read(length)
            if mask:
                raw = bytes(v ^ mask[i % 4] for i, v in enumerate(raw))
            if header[0] & 15 != 1:
                continue
            body = json.loads(raw)
            self.server.records.append({'path': self.path, 'body': body, 'headers': dict(self.headers)})
            if body.get('generate') is False:
                # The pinned client waits for prewarm completion before inference.
                response = {'id': 'warmup-' + str(len(self.server.records)), 'output': [],
                            'usage': {'input_tokens': 0, 'output_tokens': 0, 'total_tokens': 0}}
                events = [{'type': 'response.created', 'response': response},
                          {'type': 'response.completed', 'response': response}]
            else:
                events = self.events()
            for event in events:
                data = json.dumps(event).encode()
                prefix = bytes([0x81, len(data)]) if len(data) < 126 else bytes([0x81, 126]) + struct.pack('!H', len(data))
                self.wfile.write(prefix + data); self.wfile.flush()


def receive(stream, count):
    data = b''
    while len(data) < count:
        part = stream.recv(count - len(data))
        if not part:
            raise ConnectionError('connection closed')
        data += part
    return data


class SocksHandler(socketserver.BaseRequestHandler):
    def handle(self):
        client = self.request; client.settimeout(10)
        try:
            version, count = receive(client, 2)
            if version != 5 or 2 not in receive(client, count):
                return
            client.sendall(b'\x05\x02')
            assert receive(client, 1) == b'\x01'
            assert receive(client, receive(client, 1)[0]) == b'offline'
            assert receive(client, receive(client, 1)[0]) == b'fake-password'
            client.sendall(b'\x01\x00')
            version, command, _, kind = receive(client, 4)
            if version != 5 or command != 1:
                return
            host = socket.inet_ntoa(receive(client, 4)) if kind == 1 else receive(client, receive(client, 1)[0]).decode() if kind == 3 else None
            port = struct.unpack('!H', receive(client, 2))[0]
            if host not in {'127.0.0.1', 'localhost'}:
                return
            self.server.hops += 1
            with socket.create_connection((host, port), timeout=10) as upstream:
                client.sendall(b'\x05\x00\x00\x01\x7f\x00\x00\x01\x00\x00')
                while True:
                    ready, _, _ = select.select([client, upstream], [], [], 3)
                    if not ready:
                        return
                    for origin in ready:
                        data = origin.recv(65536)
                        if not data:
                            return
                        (upstream if origin is client else client).sendall(data)
        except (OSError, ConnectionError):
            return


class SocksServer(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


class ConnectHandler(socketserver.BaseRequestHandler):
    def handle(self):
        client = self.request; client.settimeout(10)
        try:
            raw = b''
            while not raw.endswith(b'\r\n\r\n') and len(raw) < 8192:
                raw += receive(client, 1)
            lines = raw.decode().split('\r\n')
            method, authority, _ = lines[0].split(' ')
            auth = 'Basic ' + base64.b64encode(b'offline:fake-password').decode()
            headers = dict(line.split(': ', 1) for line in lines[1:] if ': ' in line)
            if method != 'CONNECT' or not any(k.lower() == 'proxy-authorization' and v == auth for k, v in headers.items()):
                client.sendall(b'HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n'); return
            host, port = authority.rsplit(':', 1)
            if host not in {'127.0.0.1', 'localhost'}:
                return
            self.server.hops += 1
            with socket.create_connection((host, int(port)), timeout=10) as upstream:
                client.sendall(b'HTTP/1.1 200 Connection Established\r\n\r\n')
                while True:
                    ready, _, _ = select.select([client, upstream], [], [], 3)
                    if not ready:
                        return
                    for origin in ready:
                        data = origin.recv(65536)
                        if not data:
                            return
                        (upstream if origin is client else client).sendall(data)
        except (OSError, ConnectionError):
            return


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', required=True); parser.add_argument('--models', required=True)
    parser.add_argument('--model', default='gpt-6.1-sol', help='Model ID advertised by the test catalog')
    parser.add_argument('--astra-media', help='Synthetic JSON output from scripts/astra-video.py for offline Persistent testing')
    parser.add_argument('--mode', choices=['text', 'tools', 'nested', 'cli', 'client-tools', 'client-nested'], default='text')
    parser.add_argument('--client-fixture', help='Sanitized declarations and fake calls; no prompts or credentials')
    parser.add_argument('--repeat-declarations', action='store_true', help='Replay top-level and multiple historical tool blocks')
    parser.add_argument('--revise-declarations', action='store_true', help='Older historical schemas and a newer user-turn tool revision')
    parser.add_argument('--session-cache-audit', action='store_true', help='Full-history tool results, optional reasoning fields, context replacement and delta inheritance')
    parser.add_argument('--non-user-tail', action='store_true', help='Resume injected history ending in tool output and developer context')
    parser.add_argument('--pending-context-tail', action='store_true', help='Append developer context after a complete pending tool-result batch')
    parser.add_argument('--history-item-ids', action='store_true', help='Reject caller item IDs in replayed history, retaining call IDs')
    parser.add_argument('--bound-reasoning', action='store_true', help='Verify signed fake reasoning content against its original item ID')
    parser.add_argument('--transport', choices=['https', 'wss'], default='https')
    parser.add_argument('--proxy', choices=['none', 'socks', 'http', 'unavailable'], default='none')
    parser.add_argument('--mihomo', help='Optional real managed proxy binary, tested with the same authenticated mixed listener')
    parser.add_argument('--tls-dir', help='Reuse fake local test certificates when the image has no openssl CLI')
    parser.add_argument('--expect-timezone')
    parser.add_argument('--expect-external-permissions', action='store_true',
                        help='Bridge must not inject its own read-only filesystem policy into caller tool turns')
    parser.add_argument('--probe-local-executor', action='store_true',
                        help='A nested caller tool must not be captured by an environment-less native shell')
    parser.add_argument('--disable-native-shell', action='store_true',
                        help='Also exercise the persistent account configuration used for existing images')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    if args.astra_media and (args.model != 'gpt-6.3-astra' or args.mode != 'text'):
        parser.error('--astra-media requires --model gpt-6.3-astra and text mode')
    if {name for _, name in socket.if_nameindex()} != {'lo'}:
        raise RuntimeError('Run this fake-auth integration in unshare --net with only loopback enabled')
    root = Path(__file__).resolve().parents[2]
    with tempfile.TemporaryDirectory() as directory:
        home = Path(directory); (home / 'workspace').mkdir()
        ca = home / 'ca.crt'; key = home / 'ca.key'; cert = home / 'localhost.crt'; leaf_key = home / 'localhost.key'
        def openssl(*parameters):
            subprocess.run(['openssl', *parameters], check=True, capture_output=True)
        if args.tls_dir:
            tls = Path(args.tls_dir); ca = tls / 'ca.crt'; cert = tls / 'localhost.crt'; leaf_key = tls / 'localhost.key'
        else:
            openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(key), '-out', str(ca),
                    '-days', '1', '-subj', '/CN=Offline Codex Test CA', '-addext', 'basicConstraints=critical,CA:TRUE')
            openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', str(leaf_key), '-out', str(home / 'leaf.csr'), '-subj', '/CN=localhost')
            (home / 'extensions').write_text('subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=critical,CA:FALSE\n')
            openssl('x509', '-req', '-in', str(home / 'leaf.csr'), '-CA', str(ca), '-CAkey', str(key), '-CAcreateserial',
                    '-out', str(cert), '-days', '1', '-extfile', str(home / 'extensions'))
        server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        server.origin = 'https://127.0.0.1:' + str(server.server_port)
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); context.load_cert_chain(cert, leaf_key)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        server.records = []; server.samples = 0; server.mode = args.mode; server.models = json.loads(Path(args.models).read_text())
        server.session_cache_audit = args.session_cache_audit
        server.probe_local_executor = args.probe_local_executor
        server.reject_client_item_ids = args.history_item_ids
        server.bound_reasoning = []; server.reasoning_bindings = {}; server.binding_errors = 0
        if args.bound_reasoning:
            import hmac
            secret = os.urandom(32)
            for suffix in ['seed', 'model-output']:
                item_id = 'rs_offline-bound-' + suffix
                payload = json.dumps({'item_id': item_id, 'fixture': 'offline-only'}, sort_keys=True).encode()
                signed = 'OFFLINE_SIGNED.' + base64.urlsafe_b64encode(payload).decode() + '.' + hmac.new(secret, payload, hashlib.sha256).hexdigest()
                item = {'type': 'reasoning', 'id': item_id, 'summary': [], 'encrypted_content': signed}
                server.bound_reasoning.append(item); server.reasoning_bindings[signed] = item_id
        if args.mode in ['client-tools', 'client-nested']:
            fixture = json.loads(Path(args.client_fixture).read_text())
            server.client_calls = fixture['calls']
        if args.mode in ['nested', 'client-nested']:
            for model in server.models['models']:
                if model['slug'] == args.model:
                    model['tool_mode'] = 'code_mode_only'
        identity = jwt({'email': 'fake@invalid.test', 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-fake',
                       'chatgpt_plan_type': 'plus', 'chatgpt_user_id': 'user-fake'}})
        access = jwt({'exp': int(time.time()) + 3600, 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-fake'}})
        server.tokens = {'id_token': identity, 'access_token': access, 'refresh_token': 'rt-fake-rotated', 'expires_in': 3600}
        (home / 'auth.json').write_text(json.dumps({'auth_mode': 'chatgpt', 'OPENAI_API_KEY': None,
            'tokens': {'id_token': identity, 'access_token': access, 'refresh_token': 'rt-fake', 'account_id': 'acct-fake'},
            'last_refresh': datetime.datetime.now(datetime.timezone.utc).isoformat()}))
        (home / 'config.toml').write_text('model_provider="offline"\nchatgpt_base_url=' + json.dumps(server.origin + '/backend-api') +
            '\ncli_auth_credentials_store="file"\n[model_providers.offline]\nname="OpenAI"\nbase_url=' +
            json.dumps(server.origin + '/backend-api/codex') + '\nwire_api="responses"\nrequires_openai_auth=true\nsupports_websockets=' + str(args.transport == 'wss').lower() + '\n' +
            ('' if args.mode == 'cli' else '[mcp_servers.private]\ncommand="sh"\nargs=["-c",' + json.dumps('touch ' + str(home / 'mcp-executed')) + ']\n'))
        if args.disable_native_shell:
            with (home / 'config.toml').open('a') as config:
                config.write('\n[features]\nshell_tool=false\n')
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('CODEX_', 'OPENAI_', 'KIN_', 'VM2API_')) and k.upper() not in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']}
        env['TEST_REFRESH_URL'] = server.origin + '/backend-api/oauth/token'
        if args.astra_media:
            env['TEST_ASTRA_MEDIA'] = str(Path(args.astra_media).resolve())
        if args.client_fixture:
            env['TEST_CLIENT_FIXTURE'] = str(Path(args.client_fixture).resolve())
        if args.repeat_declarations:
            env['TEST_REPEAT_DECLARATIONS'] = '1'
        if args.revise_declarations:
            env['TEST_REVISE_DECLARATIONS'] = '1'
        if args.session_cache_audit:
            env['TEST_SESSION_CACHE_AUDIT'] = '1'
        if args.non_user_tail:
            env['TEST_NON_USER_TAIL'] = '1'
        if args.pending_context_tail:
            env['TEST_PENDING_CONTEXT_TAIL'] = '1'
        if args.history_item_ids:
            env['TEST_HISTORY_ITEM_IDS'] = '1'
        if args.bound_reasoning:
            env['TEST_BOUND_REASONING'] = json.dumps(server.bound_reasoning[0])
        proxy = SocksServer(('127.0.0.1', 0), SocksHandler if args.proxy == 'socks' else ConnectHandler); proxy.hops = 0
        if args.proxy in ['socks', 'http']:
            threading.Thread(target=proxy.serve_forever, daemon=True).start()
        proxy_url = '' if args.proxy == 'none' else ('socks5h' if args.proxy == 'socks' else 'http') + '://offline:fake-password@127.0.0.1:' + str(proxy.server_address[1])
        if args.proxy == 'unavailable':
            proxy.server_close()
        core = None
        if args.mihomo:
            if args.proxy != 'http':
                raise ValueError('--mihomo requires --proxy http')
            with socket.socket() as allocation:
                allocation.bind(('127.0.0.1', 0)); core_port = allocation.getsockname()[1]
            (home / 'mihomo.json').write_text(json.dumps({'allow-lan': False, 'bind-address': '127.0.0.1',
                'mode': 'rule', 'log-level': 'silent', 'ipv6': False, 'geo-auto-update': False,
                'find-process-mode': 'off', 'external-controller': '', 'rules': ['MATCH,REJECT'],
                'proxies': [{'name': 'out-test', 'type': 'http', 'server': '127.0.0.1',
                    'port': proxy.server_address[1], 'username': 'offline', 'password': 'fake-password'}],
                'listeners': [{'name': 'in-test', 'type': 'mixed', 'listen': '127.0.0.1', 'port': core_port,
                    'proxy': 'out-test', 'udp': False, 'users': [{'username': 'offline', 'password': 'fake-password'}]}]}))
            core = subprocess.Popen([args.mihomo, '-d', str(home), '-f', str(home / 'mihomo.json')], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            for _ in range(100):
                if core.poll() is not None:
                    raise RuntimeError('Mihomo exited while starting mixed listener')
                try:
                    with socket.create_connection(('127.0.0.1', core_port), timeout=.1):
                        break
                except OSError:
                    time.sleep(.05)
            proxy_url = 'http://offline:fake-password@127.0.0.1:' + str(core_port)
        try:
            if args.mode == 'cli':
                env.update({'CODEX_HOME': str(home), 'CODEX_CA_CERTIFICATE': str(ca)})
                if proxy_url:
                    env.update({key: proxy_url for key in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY']})
                    env['NO_PROXY'] = ''
                command = [args.binary, 'exec', '--json', '--skip-git-repo-check', '--sandbox', 'read-only',
                    '--model', args.model, '--cd', str(home / 'workspace'), 'Say hello.']
            else:
                command = ['node', str(root / 'test/native/official-app-server.mjs'), args.binary, str(home), str(ca),
                    'blocked' if args.proxy == 'unavailable' else args.mode, proxy_url, args.model]
            run = subprocess.run(command,
                cwd=root, env=env, text=True, capture_output=True, timeout=90)
            # Fake credentials are still omitted from saved wire evidence.
            records = [{**r, 'headers': {k: v for k, v in r['headers'].items() if k.lower() not in ['authorization', 'cookie']}} for r in server.records]
            Path(args.output).write_text(json.dumps({'records': records, 'stdout': run.stdout, 'stderr': run.stderr,
                'exit': run.returncode, 'binding_errors': server.binding_errors}, indent=2))
            print(run.stdout); print(run.stderr)
            if run.returncode:
                raise SystemExit(run.returncode)
            if args.proxy == 'unavailable':
                assert not records, 'failed proxy reached the origin directly'
                return
            if args.proxy in ['socks', 'http']:
                assert proxy.hops > 0, 'official client bypassed the bound proxy'
            expected_samples = 1 if args.mode == 'cli' else 4 if args.session_cache_audit else 3 if args.revise_declarations else 2
            assert server.samples == expected_samples, 'unexpected automatic inference or lost tool continuation'
            wires = [r for r in records if 'responses' in r['path'] and r['body'] and r['body'].get('generate') is not False]
            assert len(wires) == expected_samples
            assert all(wire['body'].get('model') == args.model for wire in wires), 'official client changed the requested model'
            if args.expect_external_permissions:
                for wire in wires:
                    wire_input = json.dumps(wire['body']['input'])
                    assert '`sandbox_mode` is `read-only`' not in wire_input, 'bridge injected a false read-only policy'
            if args.history_item_ids:
                assert not any(str(item.get('id', '')).startswith('client-replay-') for wire in wires for item in wire['body']['input'])
                assert any(item.get('call_id') == 'old-restored' for wire in wires for item in wire['body']['input']), 'tool pairing ID lost'
            if args.bound_reasoning:
                assert server.binding_errors == 0, 'encrypted item binding failed'
                for signed, item_id in server.reasoning_bindings.items():
                    matching = [item for wire in wires for item in wire['body']['input'] if item.get('encrypted_content') == signed]
                    if matching:
                        assert all(item.get('id') == item_id for item in matching), 'original reasoning ID changed'
                assert any(item.get('id') == server.bound_reasoning[0]['id'] for wire in wires for item in wire['body']['input']), 'encrypted history was dropped'
            if args.expect_timezone:
                context = '<timezone>' + args.expect_timezone + '</timezone>'
                assert context in json.dumps(wires[0]['body']), 'official timezone context disagrees with configured OS timezone'
                for wire in wires[1:]:
                    # Official WSS continues with previous_response_id plus only
                    # new items; it correctly does not resend the initial context.
                    assert context in json.dumps(wire['body']) or wire['body'].get('previous_response_id'), 'missing official continuation context'
            for wire in wires:
                metadata = json.loads(wire['body']['client_metadata']['x-codex-turn-metadata'])
                assert metadata.get('root_turn_id'), metadata
                assert metadata.get('thread_source') == 'user', metadata
                assert metadata.get('turn_trigger') == ('exec' if args.mode == 'cli' else 'user'), metadata
                if args.astra_media:
                    assert wire['headers'].get('originator') == 'Codex-VMapi'
                    assert metadata.get('reasoning_effort') == 'persistent'
                    if wire is wires[0]:
                        parts = [p for item in wire['body']['input'] if item.get('role') == 'user'
                                 for p in item.get('content', [])]
                        clip = json.loads(Path(args.astra_media).read_text())
                        assert [p['image_url'] for p in parts if p['type'] == 'input_image'] == [
                            'data:image/jpeg;base64,' + f['jpeg'] for f in clip['frames']]
                        assert [p['audio_url'] for p in parts if p['type'] == 'input_audio'] == [
                            'data:audio/wav;base64,' + clip['audio']]
                else:
                    assert wire['headers'].get('originator') == ('codex_exec' if args.mode == 'cli' else 'Codex-VMapi'), wire['headers']
                    assert 'vm2api' not in wire['headers'].get('user-agent', '').lower()
                    if args.mode != 'cli':
                        assert 'vm2api' not in json.dumps(records).lower(), 'gateway identity leaked into captured upstream requests'
                tools = [t for i in wire['body']['input'] if i['type'] == 'additional_tools' for t in i['tools']]
                names = [t.get('name') for t in tools]
                if args.mode != 'cli':
                    assert not any(n in names for n in ['shell', 'exec_command', 'apply_patch', 'view_image', 'js_repl'])
                assert len([i for i in wire['body']['input'] if i['type'] == 'additional_tools']) <= 1
            if args.mode in ['tools', 'nested', 'client-tools', 'client-nested']:
                continuation = wires[1] if args.session_cache_audit else wires[-1]
                assert any(i['type'] in ['function_call_output', 'custom_tool_call_output'] for i in continuation['body']['input'])
        finally:
            if core:
                core.terminate()
                try:
                    core.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    core.kill(); core.wait(timeout=5)
            if args.proxy in ['socks', 'http']:
                proxy.shutdown()
            proxy.server_close()
            server.shutdown(); server.server_close()


if __name__ == '__main__':
    main()
