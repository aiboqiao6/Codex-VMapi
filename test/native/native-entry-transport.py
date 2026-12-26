"""Capture ClientHello, negotiated TLS, HTTP/2 SETTINGS and header ordering offline.

Uses the real official/candidate executable against a loopback h2-capable origin.
Requires Debian python3-h2 in the isolated build image, not in production.
"""
import argparse
import hashlib
import importlib.util
import json
from pathlib import Path
import socket
import ssl
import struct
import threading
import time

from h2.config import H2Configuration
from h2.connection import H2Connection
from h2.events import ConnectionTerminated, DataReceived, RemoteSettingsChanged, RequestReceived, StreamEnded, StreamReset, WindowUpdated

SPEC = importlib.util.spec_from_file_location('state', Path(__file__).with_name('native-entry-state.py'))
state = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(state)


def vector(data, offset, width):
    size = int.from_bytes(data[offset:offset + width], 'big'); offset += width
    assert offset + size <= len(data)
    return data[offset:offset + size], offset + size


def numbers(data, width=2):
    assert len(data) % width == 0
    return [int.from_bytes(data[i:i + width], 'big') for i in range(0, len(data), width)]


def client_hello(data):
    # Ignore cryptographic random bytes, session IDs and public key values;
    # retain their lengths, groups, extension ordering and all static options.
    assert data[0] == 1
    size = int.from_bytes(data[1:4], 'big'); hello = data[4:4 + size]; assert len(hello) == size
    result = {'handshake_length': size, 'legacy_version': hello[:2].hex(), 'random_bytes': 32}
    offset = 34; session, offset = vector(hello, offset, 1); result['session_id_length'] = len(session)
    ciphers, offset = vector(hello, offset, 2); result['cipher_suites'] = numbers(ciphers)
    compression, offset = vector(hello, offset, 1); result['compression_methods'] = list(compression)
    extensions, offset = vector(hello, offset, 2); assert offset == len(hello)
    entries = []; index = 0
    while index < len(extensions):
        kind = int.from_bytes(extensions[index:index + 2], 'big')
        value, index = vector(extensions, index + 2, 2)
        entry = {'type': kind, 'length': len(value)}
        if kind == 51:  # key_share: retain groups and key lengths
            shares, _ = vector(value, 0, 2); pos = 0; keys = []
            while pos < len(shares):
                group = int.from_bytes(shares[pos:pos + 2], 'big'); public, pos = vector(shares, pos + 2, 2)
                keys.append({'group': group, 'key_bytes': len(public)})
            entry['keys'] = keys
        elif kind in [21, 35, 41, 44]:
            # Padding/session tickets/PSK/cookies can vary across connections.
            entry['dynamic_bytes'] = len(value)
        else:
            entry['hex'] = value.hex()
        entries.append(entry)
    result['extensions'] = entries
    return result


def peek_client_hello(stream):
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        data = stream.recv(65535, socket.MSG_PEEK)
        pos = 0; handshake = b''; records = []
        while pos + 5 <= len(data):
            kind, version, length = data[pos], data[pos + 1:pos + 3].hex(), int.from_bytes(data[pos + 3:pos + 5], 'big')
            if pos + 5 + length > len(data): break
            records.append({'type': kind, 'legacy_record_version': version, 'length': length})
            if kind == 22: handshake += data[pos + 5:pos + 5 + length]
            pos += 5 + length
        if len(handshake) >= 4 and len(handshake) >= 4 + int.from_bytes(handshake[1:4], 'big'):
            return {'records': records, 'client_hello': client_hello(handshake)}
        time.sleep(.005)
    raise TimeoutError('incomplete ClientHello')


class H2Server(state.fixture.ThreadingHTTPServer):
    def get_request(self):
        stream, address = super().get_request(); self.connections += 1
        connection_id = self.connections
        fingerprint = peek_client_hello(stream)
        secured = self.context_tls.wrap_socket(stream, server_side=True)
        secured.audit_connection_id = connection_id
        self.audit.append({'connection_id': connection_id, **fingerprint, 'tls_version': secured.version(),
                           'cipher': secured.cipher()[0], 'alpn': secured.selected_alpn_protocol()})
        return secured, address


class H2Handler:
    def __init__(self, stream, address, server):
        self.stream = stream; self.server = server
        server.context.connection_id = stream.audit_connection_id
        self.audit = next(row for row in server.audit if row['connection_id'] == stream.audit_connection_id)
        self.audit['h2_events'] = []; self.audit['requests'] = []
        self.connection = H2Connection(config=H2Configuration(client_side=False, header_encoding='utf-8'))
        self.connection.initiate_connection(); stream.sendall(self.connection.data_to_send())
        self.pending = {}; self.output = {}; stream.settimeout(5)
        try:
            while True:
                data = stream.recv(65535)
                if not data: break
                for event in self.connection.receive_data(data):
                    if isinstance(event, RemoteSettingsChanged):
                        self.audit['h2_events'].append({'type': 'settings', 'values': [
                            {'id': int(key), 'value': change.new_value} for key, change in event.changed_settings.items()]})
                    elif isinstance(event, RequestReceived):
                        self.pending[event.stream_id] = {'headers': event.headers, 'body': bytearray()}
                    elif isinstance(event, DataReceived):
                        self.pending[event.stream_id]['body'].extend(event.data)
                        self.connection.acknowledge_received_data(event.flow_controlled_length, event.stream_id)
                    elif isinstance(event, StreamEnded): self.respond(event.stream_id)
                    elif isinstance(event, StreamReset):
                        self.pending.pop(event.stream_id, None); self.output.pop(event.stream_id, None)
                    elif isinstance(event, ConnectionTerminated): return
                    elif isinstance(event, WindowUpdated): pass
                self.flush_output(); stream.sendall(self.connection.data_to_send())
        except (socket.timeout, ssl.SSLEOFError, ConnectionResetError, BrokenPipeError):
            pass
        finally: stream.close()

    def respond(self, stream_id):
        request = self.pending.pop(stream_id); headers = dict(request['headers']); path = headers[':path']
        raw = bytes(request['body'])
        if headers.get('content-encoding') == 'zstd': raw = state.fixture.decompress(raw)
        body = json.loads(raw) if raw else None
        self.server.records.append({'path': path, 'body': body, 'headers': headers})
        self.audit['requests'].append({'stream_id': stream_id, 'path': path,
                                       'header_order': [key for key, _ in request['headers']]})
        if path.endswith('/accounts/check'):
            value = {'accounts': [{'id': 'acct-fake', 'workspace_backend_origin': self.server.origin,
                     'account_routing_override': 'NO_CONSTRAINT', 'plan_type': 'plus'}], 'default_account_id': 'acct-fake'}
        elif path.endswith('/settings/user'): value = {'commit_attribution_enabled': False}
        elif 'models' in path: value = self.server.models
        elif 'analytics-events' in path: value = {}
        elif path.endswith('/responses'):
            self.server.samples += 1
            message = {'type': 'message', 'id': 'h2-msg', 'role': 'assistant', 'content': [{'type': 'output_text', 'text': 'H2_OK'}]}
            events = [{'type': 'response.created', 'response': {'id': 'h2-response'}},
                      {'type': 'response.output_item.done', 'item': message},
                      {'type': 'response.completed', 'response': {'id': 'h2-response', 'output': [message],
                       'usage': {'input_tokens': 5, 'output_tokens': 2, 'total_tokens': 7}}}]
            raw = ''.join('data: ' + json.dumps(event) + '\n\n' for event in events).encode()
            self.connection.send_headers(stream_id, [(':status', '200'), ('content-type', 'text/event-stream')])
            self.output[stream_id] = raw; return
        else: value = {}
        raw = json.dumps(value).encode()
        self.connection.send_headers(stream_id, [(':status', '200'), ('content-type', 'application/json'), ('content-length', str(len(raw)))])
        self.output[stream_id] = raw

    def flush_output(self):
        for stream_id in list(self.output):
            while stream_id in self.output:
                data = self.output[stream_id]
                available = min(self.connection.local_flow_control_window(stream_id), self.connection.max_outbound_frame_size, len(data))
                if available <= 0: break
                final = available == len(data)
                self.connection.send_data(stream_id, data[:available], end_stream=final)
                if final: self.output.pop(stream_id)
                else: self.output[stream_id] = data[available:]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--official', required=True); parser.add_argument('--candidate', required=True)
    parser.add_argument('--models', type=Path, required=True); parser.add_argument('--tls-dir', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(); args.output.mkdir(parents=True, exist_ok=True)
    args.scenario = 'transport'; args.transport = 'https'
    assert {name for _, name in socket.if_nameindex()} == {'lo'}
    harness = state.Harness(args); harness.server.shutdown(); harness.server.server_close()
    old_origin = harness.server.origin
    server = H2Server(('127.0.0.1', 0), H2Handler)
    server.connections = 0; server.context = threading.local(); server.records = state.Records(server.context)
    server.models = harness.server.models; server.samples = 0; server.compactions = 0; server.audit = []
    server.origin = 'https://127.0.0.1:' + str(server.server_port)
    server.context_tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    server.context_tls.load_cert_chain(args.tls_dir / 'localhost.crt', args.tls_dir / 'localhost.key')
    server.context_tls.set_alpn_protocols(['h2', 'http/1.1'])
    harness.server = server; harness.config = harness.config.replace(old_origin, server.origin)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    captured = {}; native = None
    try:
        for name in ['official', 'official-repeat', 'candidate']:
            harness.reset(); server.audit.clear()
            if name.startswith('official'): harness.cli(args.official, 'Reply H2_OK.')
            else:
                native = state.parity.Native(args.candidate, harness.home, harness.workspace, harness.env)
                native.start('h2', 'Reply H2_OK.'); native.wait(lambda f: f.get('type') == 'job_done'); native.close()
            assert server.samples == 1
            audit = json.loads(json.dumps(server.audit)); captured[name] = audit
            (args.output / (name + '-transport.json')).write_text(json.dumps(audit, indent=2) + '\n')
        def fingerprints(rows, sort_extensions):
            values = []
            for row in rows:
                value = {k: row[k] for k in ['client_hello', 'tls_version', 'cipher', 'alpn', 'h2_events']}
                value = json.loads(json.dumps(value))
                if sort_extensions: value['client_hello']['extensions'].sort(key=lambda entry: entry['type'])
                values.append(json.dumps(value, sort_keys=True))
            return sorted(set(values))
        equal = fingerprints(captured['official'], True) == fingerprints(captured['candidate'], True)
        exact_order_equal = fingerprints(captured['official'], False) == fingerprints(captured['candidate'], False)
        def orders(rows):
            return sorted({tuple(r['header_order']) for row in rows for r in row['requests'] if r['path'].endswith('/responses')})
        result = {'stable_clienthello_tls_h2_settings_equal': equal, 'exact_extension_order_equal': exact_order_equal,
                  'official_self_exact_order_equal': fingerprints(captured['official'], False) == fingerprints(captured['official-repeat'], False),
                  'official_extension_order_variants': len({tuple(e['type'] for e in row['client_hello']['extensions']) for row in captured['official']}),
                  'candidate_extension_order_variants': len({tuple(e['type'] for e in row['client_hello']['extensions']) for row in captured['candidate']}),
                  'model_request_header_order_equal': orders(captured['official']) == orders(captured['candidate']),
                  'official_connections': len(captured['official']), 'candidate_connections': len(captured['candidate']),
                  'alpn': sorted({r['alpn'] for rows in captured.values() for r in rows}),
                  'normalizations': ['TLS random and key-share key material; retain groups and lengths',
                     'stable comparison sorts TLS extensions; original extension orders retained and compared separately']}
        (args.output / 'summary.json').write_text(json.dumps(result, indent=2) + '\n'); print(json.dumps(result))
        assert equal and result['model_request_header_order_equal'], 'transport differences remain'
    finally:
        if native and native.process.poll() is None: native.close()
        harness.close()


if __name__ == '__main__': main()
