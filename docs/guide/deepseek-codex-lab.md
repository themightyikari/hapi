# Set up Codex with DeepSeek on a Mac

Use this fork’s bundled web app to create a separate DeepSeek conversation from a HAPI-managed Codex chat. The original stays available. The two chats share project files, so coordinate edits between them. If your goal is simply to run DeepSeek Harness, see the [agent guide](./agents.md).

## Before you start

- Run the hub, runner and adapter under the same Mac user with the default `~/.hapi` home and local `hapi.db`. Use the same build for the hub and runner. You need a working [Codex shared session](./codex-shared-sessions.md), Bun 1.4.4 for the build and Python 3.10+ for the adapter.
- Supply a **trusted private TensorFold-compatible inference server** running `DeepSeek-V4.1-Flash-1214`. The adapter expects `GET /health` with the model, status, warmup and live capacity counters, plus `POST /v1/chat/completions` with text and function calls. A generic OpenAI API URL alone is insufficient.
- The adapter authenticates local Codex requests with a private secret. Upstream requests use **no API key**. Restrict the inference service to trusted machines and use encrypted transport. Prompts, instructions, tool definitions and results may reach that service.
- For an existing installation, back up the HAPI database using a SQLite online backup, provider settings and Codex history. Wait for running work to finish before replacing processes. Keep the original binary available for rollback.

## Build from source

```sh
git clone https://github.com/themightyikari/hapi.git
cd hapi
bun install --frozen-lockfile
bun run build:single-exe
```

The examples use Apple silicon. Replace `bun-darwin-arm64` with your build target if necessary. Keep the repository root as your working directory for the setup commands.

## Install the adapter

For a **fresh installation**, create a private directory. Stop if it already contains an installation. The separate Python environment supplies `zstandard` for reading archived message data.

```sh
(
  set -eu
  umask 077
  d="$HOME/.hapi/deepseek1214"
  mkdir -p "$HOME/.hapi"
  mkdir "$d"
  cp tools/deepseek-lab/{service,bridge,agent_tools,lanes,reply_limits,archive,archive_context,fork_history}.py "$d/"
  python3 -m venv "$d/.venv"
  "$d/.venv/bin/python" -m pip install zstandard
  cat > "$d/archive-python" <<'EOF'
#!/bin/sh
exec "$(dirname "$0")/.venv/bin/python" "$@"
EOF
  chmod 700 "$d/archive-python"
  "$d/archive-python" -I -c 'import zstandard'
)
```

Create `provider.json` with a fresh loopback secret. Enter the inference origin when prompted, for example `https://spark.example:18888`. Use only the scheme, hostname and optional port. Omit `/v1`, credentials and query parameters. The command refuses to overwrite an existing file.

```sh
cd "$HOME/.hapi/deepseek1214"
.venv/bin/python -c '
import json, os, secrets
from bridge import trusted_origin
os.umask(0o077)
origin = trusted_origin(input("Private inference origin > ").strip())
with open("provider.json", "x") as out:
    json.dump(dict(origin=origin, port=19841, secret=secrets.token_hex(32)), out)
'
.venv/bin/python service.py "$PWD/provider.json"
```

Leave the service running. It listens on `127.0.0.1` only. Choose an unused port from 1024 to 65535 if necessary. Keep the settings owned by your user with mode `0600`.

**Upgrading an earlier local adapter?** Before switching to this revision of `service.py`, add the `origin` field to your private `provider.json`. Preserve the existing port, secret, archive mappings, reply preferences and archives. Install all eight Python files together. The service refuses to start when the origin is absent or malformed.

## Connect HAPI and try a disposable chat

1. From the checkout in another terminal, start `./cli/dist-exe/bun-darwin-arm64/hapi hub` for a new local hub. Open its web URL and authenticate. Keep its token private.
2. From the checkout in a third terminal, run `./cli/dist-exe/bun-darwin-arm64/hapi runner start`. Start a new Codex session through the web app on that runner. For a remote browser, follow the [private network instructions](./installation.md) using this fork’s binary.
3. Ask Codex to remember a unique test phrase. After the turn completes, choose **Fork to DeepSeek → Live fork → Create fork**. If prompted for access to the test folder on macOS, review the request on the Mac.
4. Check that the new chat is separate, then ask it for the phrase without repeating it. This first prompt contacts the inference server. Verify the original remains in the sidebar and has no new turns from the copy.

## Choose the copy method

The confirmation shows the source size and free space when the runner can measure them. To enable the storage check, use the [handoff configuration](./import-local-sessions.md#native-handoffs). Both copy methods share the project directory. Check the permission mode on the child before asking it to edit files.

**Live fork** uses Codex `thread/fork`. HAPI checks the child provider, model and ordered native turn IDs. The current worker can pass through its sandbox. An older open session can use a separate read-only worker. **Reopen and fork** opens a closed source and leaves it open. Review the confirmation before continuing.

**[Searchable archive](./deepseek-archive.md)** saves the available native transcript and corresponding HAPI messages, verifies the snapshot and indexes text locally. Use it for long, compacted or interrupted conversations. The new chat starts read-only. Ask it to search for a specific earlier decision or tool result.

## Test both Codex agent protocols offline

From the repository root, with a Codex build that supports the `multi_agent_v2` feature flag, run the following checks.

```sh
python3 -B -m unittest discover -s tools/deepseek-lab
python3 -B tools/deepseek-lab/smoke_agents.py
```

The integration test uses fresh temporary Codex homes, read-only sessions and a local simulated model. It checks two children per protocol, three overlapping requests and two distinct results returned to each parent. It does not use the live Spark or HAPI database. Use `--version v2` or `--version v1` to test one protocol.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing action | Use a HAPI-owned Codex source. Check the runner, provider settings and bundled web build. Finish active turns and approvals. An externally attached desktop session is unsupported. |
| Missing archive option | Check `archive.py` and the executable `archive-python` in the provider directory. Verify the isolated import of `zstandard` above. |
| Startup timeout | Check for a completed copy before retrying. Review macOS folder permissions on the runner. |
| 413 or oversized context | A native thread can exceed a single model request. Use a searchable archive. Increasing the reply limit cannot expand the input window. |
| Waiting for Spark or 503 | Check the loaded model and available inference capacity. [Queue and timeout details](./deepseek-archive.md#reply-limits-in-hapi) explain when to retry. |
| Printed tool markup or invalid subagent request | Check the tool timeline for actual calls. The bridge discards unexecuted markup, requests one corrected reply when tools are available and reports an error if correction fails. For an older chat that stopped with printed markup, ask it to continue from the last confirmed result. |
| Adapter error after a tool call | Inspect the latest tool results and files before repeating a command. The action may already have run. |

The bridge supports text and ordinary function calls. Image and video input, provider-specific tools and arbitrary MCP integrations are outside the verified path. The model receives bounded requests even when a complete thread is saved locally.

Set `HAPI_DEEPSEEK_FORK=0` before starting the runner and new workers to disable the integration. Let existing DeepSeek work finish before shutting down its adapter.
