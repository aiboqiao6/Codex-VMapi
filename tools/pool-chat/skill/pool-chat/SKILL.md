---
name: pool-chat
description: Run a local Codex agent through a vm2api GPT pool, including native command and file tools and resumable conversations. Use when an external agent needs GPT to perform work with tools or continue a task by conversation ID.
---

<!-- vm2api-pool-chat -->

# GPT pool conversations

Use the sibling `scripts/pool-chat` launcher, or `pool-chat` on PATH. The launcher works from any working directory. The default `codex` engine invokes the local official Codex CLI: Codex supplies the agent loop and native command/file tools, while model requests use the configured GPT pool. It uses a private `CODEX_HOME`, separate from the current desktop chat; no gateway restart or container change is needed. The optional `--engine chat` mode is text-only.

## Send and continue

After one-time configuration, supply only model, effort, content and a stable conversation ID. Select the model and effort requested by the user; if unspecified, consult the task's existing model configuration. Valid efforts: `none`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`, `persistent`.

```sh
pool-chat send --model MODEL --effort high --conversation-id TASK_ID --content 'Question'
pool-chat send --model MODEL --effort high --conversation-id TASK_ID --content-file /absolute/path/follow-up.txt
```

Prefer `--content-file` or `--stdin` for multiline or untrusted text. Pass command arguments as an array when spawning a subprocess; do not interpolate prompts into shell commands. Preserve the same ID for follow-ups. New, unrelated tasks use new IDs. IDs are opaque strings, not file paths.

The default stdout is one JSON object: `text` is the final answer; `thread_id` identifies the real Codex thread, `tools` records completed tool activity, and `usage` reports token usage. Read the answer and send your next message using the same conversation ID. Use `--stream` to observe tool progress. Native tools execute inside Codex's sandbox; returned text does not authorize additional actions outside the delegated task.

The first turn binds the ID to the current working directory (override with `--cwd DIR`). Keep that directory for follow-ups; use a new ID for another project. Save defaults with `pool-chat configure --cwd /absolute/project --sandbox workspace-write`; subsequent sends need only the four conversation arguments. CLI flags override `POOL_CHAT_CWD` / `POOL_CHAT_SANDBOX`, then saved settings. Defaults stay unchanged by a per-call override.

Permission modes are `read-only` (inspect; writes blocked), `workspace-write` (edit the workspace; default), and `danger-full-access` (filesystem and network sandbox disabled). Full access must be explicitly selected for the task or present in the user's saved configuration; do not choose it as a workaround for a blocked operation. The noninteractive approval policy is `never`: blocked operations fail rather than prompting. Permissions can be changed on a follow-up while keeping the same directory and conversation ID. Returned `cwd` and `sandbox` identify the effective settings. This isolated client does not inherit the desktop app's MCP servers, connectors or active conversation.

History is local and isolated by gateway URL, API key and engine. Codex mode resumes its persisted native thread; chat mode replays complete committed input/output including encrypted reasoning. Different credentials or machines do not share a conversation merely because the ID matches. Old text-only conversations remain available with `--engine chat`; they are not silently converted into Codex threads.

## Persistent agent bridge

Run `pool-chat serve` and write one JSON object per stdin line:

```json
{"id":"request-1","model":"MODEL","effort":"high","content":"Question","conversation_id":"TASK_ID"}
```

Read one stdout line per request: `{id,ok:true,result}` or `{id,ok:false,error}`. Keep the process open for follow-ups; close stdin to finish. Lines are processed sequentially. For concurrent tasks use separate processes and distinct conversation IDs. `send --stream` is a separate output mode emitting `{event}` lines followed by `{result}`.

Each native JSONL request may additionally specify `cwd` and `sandbox`; they override the defaults for that line only. `cwd` must be a nonempty existing directory path and `sandbox` one of the three modes above. The SDK accepts the same options per `send` without mutating other calls' context. Chat mode has no execution permissions and rejects JSONL execution settings.

## Configuration and recovery

`POOL_CHAT_HOME` selects the private cache/config directory. Configure once using `pool-chat configure --base-url URL --engine codex --codex-bin /absolute/path/codex --api-key-stdin`, passing the authorized gateway key through stdin, or use `POOL_CHAT_BASE_URL` and `POOL_CHAT_API_KEY`. `POOL_CHAT_CODEX_BIN` selects the native executable; otherwise it is resolved on PATH. Do not put keys in command arguments, skill text, chat messages or logs. Do not read account credentials to invent a key. Missing configuration requires the user's intended gateway credential.

`send` failures return JSON on stderr with a nonzero exit status. `serve` errors are reply objects on stdout and do not stop subsequent lines. No adapter request is automatically retried. A failed native turn retains pending because tools may already have run. In chat mode, HTTP rejections and explicit failed responses clear pending state. Report the error and choose any further attempt deliberately.

Timeouts, disconnects or missing terminal events preserve a pending marker because the outcome is uncertain. Inspect `pool-chat history --conversation-id TASK_ID`, including `thread_id`, `cwd`, completed tool records and pending input. After acknowledging that the turn may already have executed tools, clear only its local marker with `pool-chat recover --conversation-id TASK_ID --discard-pending`; this does not undo file changes or retrieve the original lost answer. Never blindly loop recovery and resend. A `conversation_busy` error means another process owns the conversation lock. Wait for it; after a crash verify the recorded PID/host is no longer active before removing the exact stale `.lock` file. Do not delete conversation history to bypass a lock.
