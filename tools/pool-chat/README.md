# GPT pool chat CLI and SDK

Requires Node.js 22+. The default engine also requires a local official Codex CLI supporting `exec --json`, `exec resume` and `--ignore-user-config` (verified with 0.156.0). No additional npm dependencies. Model requests use the configured gateway's existing `/v1/responses` API. Installing it does not restart the gateway or modify containers.

Version 1.1 adds actual native tool execution. The route is **dsh/external agent → pool-chat → local Codex CLI → GPT pool**. Codex supplies command/file tools, the execution loop, sandbox and native conversation persistence. This starts a separate local Codex process; it does not attach to an active desktop chat. The optional `--engine chat` retains the original text-only client.

## Install

From this repository:

```sh
node tools/pool-chat/install.mjs
```

Creates `~/.local/bin/pool-chat`, an immutable runtime under `~/.local/share/vm2api/pool-chat/<digest>`, and the `pool-chat` skill in both `~/.dsh/skills` and `~/.codex/skills`. dsh's filesystem skill provider watches that user root. Installation changes no dsh model/provider configuration. The generated skill launcher uses an absolute runtime path and works even when dsh's PATH omits `~/.local/bin`. `--prefix`, `--dsh-home`, `--codex-home` override destinations; `DSH_HOME` and `CODEX_HOME` also apply. Existing unrelated commands/skills are not overwritten. Old runtimes remain available for rollback.

Alternatively, `npm install -g ./tools/pool-chat` installs only the CLI. Copy `skill/pool-chat` to your agent's skill root. `npm pack ./tools/pool-chat` produces a portable package containing the CLI, SDK and skill, without local configuration or cache.

## Configure once

Use the gateway-issued API key (not an account login or a console cookie). To avoid process-list exposure, supply it using stdin or the `POOL_CHAT_API_KEY` environment variable:

```sh
pool-chat configure --base-url http://127.0.0.1:8791/v1 --engine codex --codex-bin /absolute/path/to/codex --api-key-stdin
# Enter the key and finish stdin, or feed stdin from your secret manager.
```

Configuration precedence: command options, nonempty environment variables, saved configuration, then defaults. Keys are accepted through stdin or environment, never a command argument. Config/cache use private directories (0700) and JSON files (0600). The client does not load the repository `.env` or account credentials. `POOL_CHAT_ENGINE` selects `codex` (default) or `chat`; `POOL_CHAT_CODEX_BIN` overrides the Codex executable. A configured absolute executable path works when an agent's PATH omits Codex.

## Four arguments and local conversation history

```sh
pool-chat send --model gpt-6.1-sol --effort high --content 'Review this design' --conversation-id design-42
pool-chat send --model gpt-6.1-sol --effort high --content 'Explain the second point' --conversation-id design-42
```

Use a model available in your pool. Efforts: `none`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`; support ultimately depends on the selected model and native Codex version. In Codex mode, the same conversation ID resumes the exact native thread, including tool results. History is isolated by normalized endpoint, API key and engine. Changing credentials or gateway starts a different history namespace. In chat mode, complete committed input/output is replayed, encrypted reasoning is preserved, and there is no server-side `previous_response_id` dependency. Old text-only conversations remain accessible with `--engine chat`; they are not silently migrated into native threads.

The first native turn binds the conversation to the current directory. Use `--cwd DIR` to select a workspace and keep that directory for follow-ups; a mismatch returns `workspace_mismatch`. Choose a new conversation ID for another project. Default sandbox is `workspace-write` with `approval_policy=never`: allowed workspace commands and file edits run, while blocked operations fail under the native sandbox. Permission changes apply to resumed threads as well. A timeout or cancellation stops only its own process group, leaving other Codex sessions alone.

### Working directory and permissions

Save defaults once (existing URL/key are preserved):

```sh
pool-chat configure --cwd /absolute/path/to/project --sandbox workspace-write
```

Or override one invocation:

```sh
pool-chat send --model gpt-6.1-sol --effort high --conversation-id inspection-42 \
  --content 'Inspect this project' --cwd /absolute/path/to/project --sandbox read-only
```

| `--sandbox` | Native permissions |
|---|---|
| `read-only` | Read and inspect; writes are blocked. |
| `workspace-write` | Run commands and edit the selected workspace; native sandbox restrictions remain. Default. |
| `danger-full-access` | Disable native sandbox restrictions on filesystem and network access. Available only when explicitly selected or saved in configuration. |

The noninteractive approval policy remains `never`: blocked operations fail instead of waiting for approval. Full access is not enabled by this update. Effective `cwd` and `sandbox` appear in each result and completed-turn history. Environment variables `POOL_CHAT_CWD` and `POOL_CHAT_SANDBOX` override saved defaults; CLI options override those environment variables. Paths are canonicalized, directories must exist, and invalid modes fail before starting Codex. See the [official permission options](https://learn.chatgpt.com/docs/cli/reference).

JSONL requests may override `cwd` and `sandbox` independently per line. Omitted fields use the process/configured defaults; a line's override does not change the defaults for later lines:

```json
{"id":"r1","model":"gpt-6.1-sol","effort":"high","content":"Inspect this project","conversation_id":"inspection-42","cwd":"/absolute/path/to/project","sandbox":"read-only"}
```

The SDK accepts `cwd` and `sandbox` in either `new CodexPoolClient({...})` or `client.send({...})`. Per-send overrides leave the original client unchanged. These execution settings apply only to the native `codex` engine; JSONL chat requests with execution settings are rejected rather than silently ignoring them.

Native state lives under `POOL_CHAT_HOME/codex/SCOPE` using a private `CODEX_HOME`. User Codex configuration and desktop credentials are not loaded; the provider is explicitly pinned to the configured GPT pool and its key is excluded from native shell tool environments. Existing desktop MCP servers, connectors and host-provided tools are not automatically inherited. This version supports native built-in tools; a richer interactive approval/MCP client can use the [official app-server protocol](https://learn.chatgpt.com/docs/app-server) later without changing the pool API. The simpler headless path uses [official non-interactive Codex and resume](https://learn.chatgpt.com/docs/non-interactive-mode).

Prompts up to 4 MiB can be passed through `--stdin` or `--content-file FILE` instead of `--content`; use exactly one source. Use subprocess argument arrays rather than shell interpolation. Default stdout is a single JSON result with `ok`, `engine`, `conversation_id`, `thread_id`, `turn`, `model`, `effort`, `cwd`, `sandbox`, `text`, `usage`, `tools`, and `output`. Native `tools` records completed command/file tool activity; `text` is the final answer. Chat mode returns `response_id` instead of native thread/tool metadata. `--text` emits assistant text only. `--stream` emits JSONL `{event}` lines (including native tool activity) followed by `{result}`; events are provisional until completion is saved. CLI errors emit `{ok:false,error:{code,message,status?}}` on stderr and exit nonzero.

## Bidirectional JSONL bridge

Start `pool-chat serve`; send one JSON object per stdin line and read one reply line from stdout. The process stays open for additional messages. Newline characters inside a prompt must be JSON-escaped. Closing stdin finishes after queued requests. A malformed request produces an error line and processing continues.

```json
{"id":"r1","model":"gpt-6.1-sol","effort":"high","content":"Question","conversation_id":"agent-task-42"}
{"id":"r2","model":"gpt-6.1-sol","effort":"low","content":"Follow up","conversation_id":"agent-task-42"}
```

Success: `{id,ok:true,result:{text,...}}`. Failure: `{id?,ok:false,error:{code,message,status?}}`. IDs correlate requests and replies; they are separate from conversation IDs. Requests are sequential in one process. For concurrent independent conversations use multiple processes. It is a request/reply bridge: the external agent decides the next prompt; the client does not autonomously run agents or execute GPT tool output.

Python example (no shell, no third-party libraries):

```python
import json, subprocess

bridge = subprocess.Popen(
    ["pool-chat", "serve"], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    text=True, encoding="utf-8", bufsize=1,
)
def ask(content):
    request = dict(model="gpt-6.1-sol", effort="high",
                   content=content, conversation_id="design-42")
    bridge.stdin.write(json.dumps(request) + "\n")
    bridge.stdin.flush()
    reply = json.loads(bridge.stdout.readline())
    if not reply["ok"]:
        raise RuntimeError(reply["error"])
    return reply["result"]["text"]

try:
    print(ask("Review this design"))
    print(ask("Explain the main risk"))
finally:
    bridge.stdin.close()
    bridge.wait()
```

## SDK

```js
import { CodexPoolClient } from '@codex-vmapi/pool-chat/codex'
const client = new CodexPoolClient({
  baseUrl: process.env.POOL_CHAT_BASE_URL,
  apiKey: process.env.POOL_CHAT_API_KEY,
  // home: '/private/state/pool-chat', timeoutMs: 300000,
  // codexBin: '/opt/homebrew/bin/codex', cwd: '/your/workspace', sandbox: 'workspace-write'
})
const result = await client.send({
  model: 'gpt-6.1-sol', effort: 'high', content: 'Question',
  conversationId: 'agent-task-42',
  // signal: abortController.signal, onEvent: event => observe(event)
})
console.log(result.text)
```

For the original text-only SDK use `PoolChatClient` from `@codex-vmapi/pool-chat`. It intentionally performs no tool execution.

## Failure handling and storage

```sh
pool-chat list
pool-chat history --conversation-id agent-task-42
pool-chat recover --conversation-id agent-task-42 --discard-pending
```

Only a verified completed response is committed. Partial output is never treated as success. Timeout, cancellation, connection loss, or missing terminal completion leaves a pending record and blocks later sends to that ID with `pending_turn`. Inspect history and explicitly acknowledge the uncertain outcome with `recover`; it clears only the local pending record, does not undo tool/file effects, and cannot retrieve a lost answer. Recovery may permit a duplicate if you resend. Native failures retain pending because tools may already have executed; a missing executable clears pending because the process never started. In chat mode, HTTP rejections and explicit failed responses clear pending. Native history remains authoritative, including partial or failed turns not committed to the adapter's completed-turn summary. No adapter retry or fallback service; provider request and stream retry counts are set to zero.

One conversation has a process-wide file lock for its entire request and commit; another process receives `conversation_busy`. Different IDs can proceed concurrently. After an unclean process exit, verify the PID and host recorded in the exact `.lock` file are no longer active before removing it. Locks are never stolen based on age. SIGINT/SIGTERM cancels the active request and retains its uncertain pending state. Default request timeout is 300 seconds; `--timeout-ms` accepts 1–3600000.

Default home: `$POOL_CHAT_HOME` or `${XDG_STATE_HOME:-~/.local/state}/vm2api/pool-chat`. Config is `config.json`; conversation files are `conversations/SCOPE/SHA256_ID.json`, with adjacent `.lock` files. SCOPE hashes the engine-qualified endpoint and a hash of the API key; the key is not stored in history. Do not publish the cache: prompts, tool results and answers are private, stored unencrypted with owner-only permissions. Native Codex may manage/compact its own context. The adapter's request, event stream and each cache file are limited to 32 MiB. Adapter history is never silently truncated; choose a new ID if it exceeds a limit. Chat HTTP redirects are rejected to avoid forwarding credentials; native transport behavior is owned by Codex.

## Tests

```sh
node --test test/unit/pool-chat.test.mjs test/unit/pool-chat-codex.test.mjs
# Opt in to a real local Codex executable against a mock HTTP provider:
POOL_CHAT_TEST_CODEX_BIN=/opt/homebrew/bin/codex node --test test/native/pool-chat-codex.test.mjs
```

These use isolated local HTTP servers, temporary workspaces, private Codex homes and synthetic keys. The native test exercises actual command execution, file writes and cross-process thread resume. They never contact the real gateway or use existing accounts.
