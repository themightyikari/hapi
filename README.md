# HAPI for Codex + DeepSeek

Run coding agents on your own machine and use them from a browser or phone. This community fork of [tiann/hapi](https://github.com/tiann/hapi) lets you take a Codex conversation to a self-hosted DeepSeek model while keeping the original chat available.

**[Set up the fork](docs/guide/deepseek-codex-lab.md)** · [Large conversations](docs/guide/deepseek-archive.md) · [Account switching](docs/guide/codex-shared-sessions.md#automatic-account-switching-in-this-fork) · [All agents](docs/guide/agents.md)

![A Codex conversation continues on its original thread. A separate DeepSeek chat starts from either a native copy or a searchable local archive.](docs/public/codex-deepseek.svg)

## Choose how to continue a chat

In the web app, open an idle Codex conversation and choose **⋮ → Fork with DeepSeek 1214**.

| If your chat is… | Choose | What opens |
| --- | --- | --- |
| Complete and fits the model request | **Create fork** | A native Codex child using DeepSeek. HAPI checks the model and the ordered turn IDs against the source. |
| Long, compacted or interrupted | **Searchable archive → Create archive copy** | A read-only start with recent excerpts and a searchable snapshot of available Codex and HAPI history, including text from tool results. |
| Closed and eligible for a native fork | **Reopen and fork** | HAPI reopens the original, checks that it is ready and creates a separate chat. |

The two chats share **project files**. Their messages evolve independently. The archive keeps older material available for lookup, and the model receives selected context on each request. [See how verification and retrieval work](docs/guide/deepseek-archive.md).

## What this fork adds

- **Progress you can leave open or minimize.** Watch the archive copy, index both histories, verify the snapshot and open the new session. Return to **View progress** in the same tab.
- **Per-chat reply limits.** Pick 8K, 16K, **32K** (default), 64K or 128K. The adapter adjusts the response timeout. [See limits and queue behavior](docs/guide/deepseek-archive.md#reply-limits-in-hapi).
- **Spark capacity checks.** The adapter waits up to ten minutes for capacity. The web app distinguishes **Waiting for Spark** from **Generating**.
- **Stable chat titles.** **Name once** protects imported titles, your edits and the first agent title by default. You can rename a chat or change the policy under **Settings → General → Agent session titles**.
- **Same-workspace Codex sign-in changes.** HAPI-owned workers can pick up a new file-backed login once their chats and queues are idle. Wait for the confirmation in HAPI. [Requirements and exceptions](docs/guide/codex-shared-sessions.md#automatic-account-switching-in-this-fork).

## Build this version

Use **Bun 1.4.4** and build from this checkout. The upstream npm installer and hosted web client follow upstream releases.

```sh
git clone https://github.com/themightyikari/hapi.git
cd hapi
bun install --frozen-lockfile
bun run build:single-exe
```

On Apple silicon the combined CLI, hub and bundled web app are in `cli/dist-exe/bun-darwin-arm64/hapi`. For a fresh local setup, run that executable with `hub` and open the URL it prints. Use this build for the runner too.

**DeepSeek is optional and experimental.** The [Mac setup guide](docs/guide/deepseek-codex-lab.md) covers the local adapter, private provider file and required TensorFold-compatible inference service. The integration uses Codex tools with DeepSeek V4.1 Flash 1214. Standalone DeepSeek Harness (DSH) has separate sessions and settings.

> **Privacy** — Only connect an inference server you trust. Prompts can contain source code, chat history and tool output. Keep provider settings, archives and backups private. The adapter listens on loopback. For remote access, expose only the authenticated HAPI hub through a [private connection such as Tailscale](docs/guide/installation.md).

## More from HAPI

HAPI also supports Claude Code, Cursor Agent, Grok Build, OpenCode, Kimi, Copilot, Antigravity, Pi and DSH. Use the web client for this fork’s controls, including in a phone browser. Upstream native clients have their own feature sets.

[Web / PWA](docs/guide/pwa.md) · [Native apps](docs/guide/native-apps.md) · [Shared Codex sessions](docs/guide/codex-shared-sessions.md) · [How it works](docs/guide/how-it-works.md) · [Voice](docs/guide/voice-assistant.md) · [FAQ](docs/guide/faq.md)

## Credits

Built on [HAPI by tiann and contributors](https://github.com/tiann/hapi). HAPI means “哈皮”, a Chinese transliteration of [Happy](https://github.com/slopus/happy). See the [license](LICENSE).
