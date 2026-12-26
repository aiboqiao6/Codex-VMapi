"""Offline long-context, restart and WebSocket reuse tests using real executables."""
import argparse
import datetime
import difflib
import importlib.util
import json
import os
from pathlib import Path
import socket
import ssl
import subprocess
import tempfile
import threading
import time

SPEC = importlib.util.spec_from_file_location('parity', Path(__file__).with_name('native-entry-parity.py'))
parity = importlib.util.module_from_spec(SPEC); SPEC.loader.exec_module(parity)
fixture = parity.fixture


class Records(list):
    def __init__(self, context):
        super().__init__(); self.context = context

    def append(self, item):
        if 'responses' in item.get('path', '') and item.get('body'):
            self.context.current_response_body = item['body']
        super().append({**item, 'connection_id': getattr(self.context, 'connection_id', None)})


class Server(fixture.ThreadingHTTPServer):
    def get_request(self):
        stream, address = super().get_request()
        self.connections += 1
        stream.audit_connection_id = self.connections
        return stream, address


class Handler(fixture.Handler):
    def setup(self):
        super().setup()
        self.server.context.connection_id = self.connection.audit_connection_id

    def events(self):
        self.server.samples += 1
        current = self.server.samples
        # The first normal sample invokes a configured official built-in tool;
        # its usage crosses the configured automatic compaction boundary.
        body = getattr(self.server.context, 'current_response_body', {})
        compact = any(item.get('type') == 'compaction_trigger' for item in body.get('input', []))
        if self.server.scenario == 'connection-loop' and current == self.server.loop_samples // 2:
            time.sleep(self.server.idle_seconds)
        if compact:
            self.server.compactions += 1
            output = {'type': 'compaction', 'encrypted_content': 'OFFLINE_COMPACTION_CHECKPOINT'}
            total = 30
        elif self.server.scenario == 'long-history' and current == 1:
            output = {'type': 'message', 'id': 'long-context-first', 'role': 'assistant',
                      'content': [{'type': 'output_text', 'text': 'LONG_CONTEXT_STORED'}]}
            total = 210000
        elif (self.server.scenario == 'compact' and current == 1) or (self.server.scenario == 'connection-loop' and current < self.server.loop_samples):
            output = {'type': 'function_call', 'id': 'plan-1', 'call_id': 'call-plan-1', 'name': 'update_plan',
                      'namespace': 'functions', 'arguments': '{"plan":[{"step":"offline check","status":"completed"}]}'}
            if self.server.scenario == 'connection-loop':
                output.update({'id': 'plan-' + str(current), 'call_id': 'call-plan-' + str(current)})
            total = 2000 if self.server.scenario == 'compact' else 40
        else:
            text = 'AFTER_COMPACT' if self.server.scenario == 'compact' else 'STATE_OK'
            output = {'type': 'message', 'id': 'msg-' + str(current), 'role': 'assistant',
                      'content': [{'type': 'output_text', 'text': text}]}
            total = 40
        response_id = 'response-' + str(current)
        items = [output]
        if self.server.scenario in ['resume', 'long-history'] and not compact:
            items.insert(0, {'type': 'reasoning', 'id': 'reasoning-' + str(current),
                            'summary': [{'type': 'summary_text', 'text': 'Offline reasoning summary'}],
                            'encrypted_content': 'OFFLINE_OPAQUE_REASONING'})
        result = [{'type': 'response.created', 'response': {'id': response_id}}]
        result += [{'type': 'response.output_item.done', 'output_index': index, 'item': item}
                   for index, item in enumerate(items)]
        result.append({'type': 'response.completed', 'response': {'id': response_id, 'output': items,
                      'usage': {'input_tokens': total - 5, 'output_tokens': 5, 'total_tokens': total}}})
        return result


class Harness:
    def __init__(self, args):
        self.args = args; self.temporary = tempfile.TemporaryDirectory(prefix='native-state-')
        self.root = Path(self.temporary.name); self.home = self.root / 'home'; self.workspace = self.root / 'workspace'
        self.home.mkdir(); self.workspace.mkdir()
        self.server = Server(('127.0.0.1', 0), Handler)
        self.server.connections = 0; self.server.context = threading.local(); self.server.records = Records(self.server.context)
        self.server.models = json.loads(args.models.read_text()); self.server.samples = 0; self.server.compactions = 0
        self.server.scenario = args.scenario; self.server.mode = 'text'
        self.server.loop_samples = getattr(args, 'turns', 30); self.server.idle_seconds = getattr(args, 'idle_seconds', 0)
        tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); tls.load_cert_chain(args.tls_dir / 'localhost.crt', args.tls_dir / 'localhost.key')
        tls.set_alpn_protocols(['http/1.1']); self.server.socket = tls.wrap_socket(self.server.socket, server_side=True)
        self.server.origin = 'https://127.0.0.1:' + str(self.server.server_port)
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.env = {k: v for k, v in os.environ.items() if not k.upper().startswith(('CODEX_', 'OPENAI_', 'KIN_', 'VM2API_'))
                    and k.upper() not in ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY']}
        self.env.update({'CODEX_HOME': str(self.home), 'CODEX_CA_CERTIFICATE': str(args.tls_dir / 'ca.crt')})
        identity = fixture.jwt({'email': 'fake@invalid.test', 'https://api.openai.com/auth': {
            'chatgpt_account_id': 'acct-fake', 'chatgpt_plan_type': 'plus', 'chatgpt_user_id': 'user-fake'}})
        access = fixture.jwt({'exp': int(time.time()) + 3600, 'https://api.openai.com/auth': {'chatgpt_account_id': 'acct-fake'}})
        self.auth = {'auth_mode': 'chatgpt', 'OPENAI_API_KEY': None, 'tokens': {'id_token': identity, 'access_token': access,
            'refresh_token': 'fake-refresh', 'account_id': 'acct-fake'}, 'last_refresh': datetime.datetime.now(datetime.timezone.utc).isoformat()}
        self.config = 'model_provider="offline"\nmodel_reasoning_effort="high"\nchatgpt_base_url=' + json.dumps(self.server.origin + '/backend-api') + \
            '\ncli_auth_credentials_store="file"\n' + ('model_auto_compact_token_limit=1000\n' if args.scenario == 'compact' else
            'model_auto_compact_token_limit=200000\n' if args.scenario == 'long-history' else '') + \
            '[features]\napps=false\nplugins=false\nmulti_agent=false\nmulti_agent_v2=false\n' + \
            '[tools.update_plan]\nenabled=true\n[model_providers.offline]\nname="OpenAI"\nbase_url=' + \
            json.dumps(self.server.origin + '/backend-api/codex') + '\nwire_api="responses"\nrequires_openai_auth=true\nsupports_websockets=' + \
            str(args.transport == 'wss').lower() + '\n'
        self.reset()

    def reset(self):
        import shutil
        shutil.rmtree(self.home); self.home.mkdir()
        (self.home / 'auth.json').write_text(json.dumps(self.auth)); (self.home / 'config.toml').write_text(self.config)
        (self.home / 'installation_id').write_text('11111111-1111-4111-8111-111111111111\n')
        self.server.records.clear(); self.server.samples = 0; self.server.compactions = 0

    def cli(self, binary, text, resume=None):
        command = [binary, *(['exec'] if binary == self.args.official else []), '--json', '--skip-git-repo-check',
                   '--sandbox', 'read-only', '--model', 'gpt-6.1-sol', '--cd', str(self.workspace)]
        command += ['resume', resume, text] if resume else [text]
        run = subprocess.run(command, cwd=self.workspace, env=self.env, stdin=subprocess.DEVNULL,
                             text=True, capture_output=True, timeout=180 if self.args.scenario == 'connection-loop' else 80)
        assert run.returncode == 0, run.stderr[-3000:]
        events = [json.loads(line) for line in run.stdout.splitlines() if line.startswith('{')]
        thread = next(e['thread_id'] for e in events if e.get('type') == 'thread.started')
        return {'thread_id': thread, 'events': events}

    def save(self, name, frames):
        safe = [{**r, 'headers': {k: v for k, v in r['headers'].items() if k.lower() not in ['authorization', 'cookie']}}
                for r in self.server.records]
        (self.args.output / (name + '.json')).write_text(json.dumps({'records': safe, 'frames': frames,
            'samples': self.server.samples, 'compactions': self.server.compactions}, indent=2) + '\n')
        return json.loads(json.dumps(self.server.records))

    def close(self):
        self.server.shutdown(); self.server.server_close(); self.temporary.cleanup()


def verify_resumed_raw_events(frames):
    events = [frame['event'] for frame in frames if frame.get('type') == 'stream_event']
    items = [event['params']['item'] for event in events if event['method'] == 'rawResponseItem/completed']
    completions = [event['params'] for event in events if event['method'] == 'rawResponse/completed']
    assert completions, 'resumed session lost raw response completion and usage events'
    assert any(item.get('type') == 'reasoning' and item.get('encrypted_content') == 'OFFLINE_OPAQUE_REASONING'
               for item in items), 'resumed session lost original opaque reasoning'
    assert all(item['usage']['totalTokens'] > 0 for item in completions), 'raw usage missing'
    done_index = next(i for i, frame in enumerate(frames) if frame.get('type') == 'job_done')
    assert all(i < done_index for i, frame in enumerate(frames)
               if frame.get('event', {}).get('method', '').startswith('rawResponse')), 'raw event arrived after job_done'
    return len(items) + len(completions)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--official', required=True); parser.add_argument('--candidate', required=True)
    parser.add_argument('--models', type=Path, required=True); parser.add_argument('--tls-dir', type=Path, required=True)
    parser.add_argument('--transport', choices=['https', 'wss'], default='https')
    parser.add_argument('--scenario', choices=['compact', 'resume', 'reuse', 'long-history', 'connection-loop'], required=True)
    parser.add_argument('--turns', type=int, default=12); parser.add_argument('--idle-seconds', type=float, default=0)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args(); args.output.mkdir(parents=True, exist_ok=True)
    assert {name for _, name in socket.if_nameindex()} == {'lo'}, 'run inside a loopback-only namespace'
    harness = Harness(args); native = None; result = {'scenario': args.scenario, 'transport': args.transport}
    try:
        if args.scenario == 'compact':
            harness.cli(args.official, 'Update the plan and finish the offline check.')
            official = harness.save('official', [])
            assert harness.server.compactions >= 1, 'official workload did not trigger compaction'
            harness.reset(); native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env)
            native.start('compact', 'Update the plan and finish the offline check.')
            native.wait(lambda f: f.get('type') == 'job_done', timeout=80); native.close()
            candidate = harness.save('candidate', native.frames)
            assert harness.server.compactions >= 1
            def cleaned(rows):
                rows = [{k: v for k, v in r.items() if k != 'connection_id'} for r in rows]
                return parity.comparisons(rows)
            a, b = cleaned(official), cleaned(candidate)
            (args.output / 'diff.txt').write_text('\n'.join(difflib.unified_diff(json.dumps(a, indent=2).splitlines(), json.dumps(b, indent=2).splitlines())))
            assert a == b, 'compaction request sequence differs'
            result.update({'passed': True, 'compactions': harness.server.compactions, 'model_request_sequence_equal': True})
        elif args.scenario == 'resume':
            first = harness.cli(args.official, 'Remember marker RESTART_MARKER.')
            harness.server.records.clear(); harness.cli(args.official, 'Repeat the marker.', resume=first['thread_id'])
            official = harness.save('official-resume', [])
            harness.reset(); native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env)
            native.start('before', 'Remember marker RESTART_MARKER.')
            done = native.wait(lambda f: f.get('type') == 'job_done'); native.close()
            thread = done['thread_id']; harness.server.records.clear()
            native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env, resume=thread)
            assert native.ready.get('resumed_thread_id') == thread
            native.start('after', 'Repeat the marker.', thread_id=thread)
            native.wait(lambda f: f.get('type') == 'job_done'); native.close()
            candidate = harness.save('native-resume', native.frames)
            a = parity.comparisons([{k: v for k, v in r.items() if k != 'connection_id'} for r in official])
            b = parity.comparisons([{k: v for k, v in r.items() if k != 'connection_id'} for r in candidate])
            assert a == b, 'resumed model requests differ'
            assert 'RESTART_MARKER' in json.dumps(candidate)
            raw_events = verify_resumed_raw_events(native.frames)
            result.update({'passed': True, 'cross_process_resume_equal': True, 'history_marker_preserved': True,
                           'raw_response_events_after_resume': raw_events,
                           'raw_event_output_complete': raw_events > 0})
        elif args.scenario == 'long-history':
            import shutil
            history = [{'type': 'message', 'role': 'user', 'content': [{'type': 'input_text',
                'text': ('history-%03d ' % index) + 'alpha beta gamma delta ' * 350}]} for index in range(96)]
            native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env)
            native.start('seed-history', 'Store this context.', history=history)
            done = native.wait(lambda f: f.get('type') == 'job_done', timeout=80); native.close()
            thread = done['thread_id']; harness.save('history-seed', native.frames)
            snapshot = harness.root / 'checkpoint'; shutil.copytree(harness.home, snapshot)
            harness.server.records.clear()
            harness.cli(args.official, 'Continue the long context.', resume=thread)
            official = harness.save('official-long-resume', [])
            assert harness.server.compactions >= 1
            shutil.rmtree(harness.home); shutil.copytree(snapshot, harness.home)
            harness.server.records.clear(); harness.server.samples = 1; harness.server.compactions = 0
            native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env, resume=thread)
            native.start('long-resumed', 'Continue the long context.', thread_id=thread)
            native.wait(lambda f: f.get('type') == 'job_done', timeout=80); native.close()
            candidate = harness.save('native-long-resume', native.frames)
            a = parity.comparisons([{k: v for k, v in r.items() if k != 'connection_id'} for r in official])
            b = parity.comparisons([{k: v for k, v in r.items() if k != 'connection_id'} for r in candidate])
            (args.output / 'diff.txt').write_text('\n'.join(difflib.unified_diff(json.dumps(a, indent=2).splitlines(), json.dumps(b, indent=2).splitlines())))
            assert a == b, 'long-context compaction sequence differs after restart'
            assert harness.server.compactions >= 1
            verify_resumed_raw_events(native.frames)
            result.update({'passed': True, 'history_items': len(history), 'history_utf8_bytes': len(json.dumps(history).encode()),
                           'compactions': harness.server.compactions, 'model_request_sequence_equal': True,
                           'raw_event_output_complete': any(f.get('event', {}).get('method', '').startswith('rawResponse') for f in native.frames),
                           'checkpoint_source': 'same official rollout snapshot, loaded through original resume APIs'})
        elif args.scenario == 'connection-loop':
            started_at = time.monotonic()
            harness.cli(args.official, 'Complete the plan steps then reply STATE_OK.')
            official = harness.save('official-connection-loop', [])
            harness.reset(); native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env)
            native.start('connection-loop', 'Complete the plan steps then reply STATE_OK.')
            native.wait(lambda f: f.get('type') == 'job_done', timeout=150); native.close()
            candidate = harness.save('native-connection-loop', native.frames)
            def model_rows(rows):
                return [r for r in rows if 'responses' in r['path'] and r['body'] and r['body'].get('generate') is not False]
            a = parity.comparisons([{k: v for k, v in r.items() if k != 'connection_id'} for r in official])
            b = parity.comparisons([{k: v for k, v in r.items() if k != 'connection_id'} for r in candidate])
            (args.output / 'diff.txt').write_text('\n'.join(difflib.unified_diff(json.dumps(a, indent=2).splitlines(), json.dumps(b, indent=2).splitlines())))
            assert a == b, 'longer connection sampling sequence differs'
            counts = {name: len({r['connection_id'] for r in model_rows(rows)}) for name, rows in [('official', official), ('candidate', candidate)]}
            result.update({'passed': True, 'samples_per_run': args.turns, 'idle_seconds_per_run': args.idle_seconds,
                'elapsed_seconds': round(time.monotonic() - started_at, 2), 'sampling_connections': counts,
                'model_request_sequence_equal': True})
        else:
            native = parity.Native(args.candidate, harness.home, harness.workspace, harness.env)
            thread = None
            for i in range(args.turns):
                if i == args.turns // 2 and args.idle_seconds: time.sleep(args.idle_seconds)
                native.start('turn-' + str(i), 'Reply STATE_OK. Turn ' + str(i), **({'thread_id': thread} if thread else {}))
                done = native.wait(lambda f: f.get('type') == 'job_done'); thread = done['thread_id']
            native.close(); rows = harness.save('reuse', native.frames)
            responses = [r for r in rows if 'responses' in r['path'] and r['body'] and r['body'].get('generate') is not False]
            assert len(responses) == args.turns
            connections = sorted({r['connection_id'] for r in responses})
            assert len(connections) < args.turns if args.transport == 'wss' else True
            result.update({'passed': True, 'turns': args.turns, 'idle_seconds': args.idle_seconds,
                           'sampling_connections': len(connections), 'websocket_reuse_observed': len(connections) < args.turns})
        (args.output / 'summary.json').write_text(json.dumps(result, indent=2) + '\n'); print(json.dumps(result))
    finally:
        if native and native.process.poll() is None: native.close()
        harness.close()


if __name__ == '__main__': main()
