# HAPI · One browser for your coding agents

Start a feature in **Codex** on your laptop, review a **Claude Code** change from your phone, and bring a **DeepSeek Harness (DSH)** session back to its terminal. The agents and project files stay on the computers that run them. Your browser only needs access to the HAPI hub.

**[Build this fork](#build-this-fork)** · [Import a chat](#import-a-chat) · [Send it back](#send-it-back) · [DeepSeek 1214](#fork-to-deepseek-1214) · [Subagents](#follow-subagents) · [DSH controls](#steer-deepseek-harness) · [Display and resources](#tune-the-workspace)

![HAPI in dark mode with two computers, project chats, live resource bars, and a Codex conversation with Subagents, Send back to Codex and Fork to DeepSeek in its header.](assets/tour/home.png)

*The web app built from this fork. Screenshots use a fictional Trail Atlas project, sample messages and simulated machine readings. Select an image to zoom in.*

[Upstream HAPI](https://github.com/tiann/hapi) supplies the hub, runners, remote chat, tools, files and approvals. This fork brings device history, handoffs, DeepSeek copies and agent activity into the chat window. Start with the action that matches what you want to keep.

| I want to… | Click | What happens to the history |
| --- | --- | --- |
| Pick up a chat I started locally | **Import** | HAPI reads the saved transcript on the selected computer. |
| Work in the original app again | **Send back to…** | The native thread continues under one writer at a time. |
| Try another model without changing the conversation | **Fork to DeepSeek → Live fork** | Codex creates a child with its own messages. |
| Ask about a long, compacted project | **Fork to DeepSeek → Searchable archive** | A read-only start with recent excerpts and older records available on demand. |

## Import a chat

1. Finish the current turn and close that thread in the native app. Leave the HAPI runner online.
2. Choose **Import** above the chat list. Pick a computer, then **Codex**, **Claude Code** or **DSH**. Search by title, folder or session ID.
3. Select a result. Check its device, project and estimated transcript size. Choose **Import into HAPI**, then **Reopen** if prompted. If the row already says **In HAPI**, use **Open in HAPI**.

| Find a conversation on a connected device | Review what will be copied |
| --- | --- |
| ![Import picker with MacBook Pro selected, three installed agents and a list of local chats.](assets/tour/browse.png) | ![Import confirmation for Trail map tile cache showing the source folder, a 4 MiB transcript and the Import into HAPI button.](assets/tour/import.png) |

The example copies roughly **4 MiB** of history. Project files stay on the Mac. If the transcript changes during review, refresh the list and select it again. [Import sources and limits](docs/guide/import-local-sessions.md)

## Send it back

Open **Chat devices** to find the current owner of a thread. In the chat header, choose **Send back to Codex**, **Send back to Claude Code** or **Send back to DSH**. If the agent is busy, choose **Send back when finished**. You can cancel a waiting handoff.

| From HAPI to Codex | From Claude Code back to HAPI |
| --- | --- |
| ![Codex handoff on MacBook Pro with immediate and after-work options.](assets/tour/handoff.png) | ![Claude Code owns the chat on Studio. Bring back to HAPI and Check ownership are available.](assets/tour/return.png) |

<details>
<summary><strong>Find the device that owns a thread</strong></summary>

Search for the app, computer or title. In this example, Claude Code on Studio owns **Contrast in dark mode**. The other six threads are with HAPI.

<p align="center"><img src="assets/tour/devices.png" width="480" alt="Chat devices with a search field and current owners for seven conversations across two computers."></p>

</details>

Finish the turn in the native app, close that thread and click **Bring back to HAPI**. HAPI checks the native session before resuming. If the app still holds the chat, use **Check ownership**. You can keep reading in HAPI while the other app has control.

- **Codex** continues the original thread. On a Mac, HAPI checks the last saved turn before opening Codex Desktop.
- **Claude Code** resumes the saved transcript in Terminal on macOS. HAPI checks for new messages on return.
- **DSH** uses a shared persistent profile. Saved conversation text comes back. Attachments and tool events stay in DSH.

HAPI labels, approvals and unsent drafts stay in HAPI. On a guided runner, use **Copy command** in the folder shown on the original device. [Enable handoffs and try a round trip](docs/guide/import-local-sessions.md#native-handoffs)

## Fork to DeepSeek 1214

Keep the Codex tools and try **DeepSeek V4.1 Flash 1214** on your own inference server. This optional integration needs the [Mac adapter and a compatible inference service](docs/guide/deepseek-codex-lab.md). Standalone DSH has [separate controls](#steer-deepseek-harness).

Open an idle Codex chat and click **Fork to DeepSeek**. Review the source size and available storage when reported. Choose one path.

| Live fork | Searchable archive |
| --- | --- |
| ![Live fork selected for an 82 MiB transcript, with available disk space and Create fork.](assets/tour/fork.png) | ![Searchable archive selected, with snapshot size, shared file warning and Create archive copy.](assets/tour/archive.png) |
| **Create fork** copies a compatible native thread. HAPI checks the provider, model and ordered turn IDs. **Reopen and fork** also opens a closed source. | **Create archive copy** saves a snapshot and indexes available Codex and HAPI text, including tool results. Use it when the history is compacted, interrupted or too large for a single request. |

> **Both chats share project files.** Changes to files are visible to both. New messages stay on their own branches. Sending a fork back to Codex continues that fork. It never merges the new messages into its parent.

### Watch a large copy finish

<p align="center"><img src="assets/tour/progress.png" width="470" alt="Archive progress at step two of five with 54 of 82 MiB indexed and 1,815 searchable entries."></p>

The percentage tracks the **current stage**. HAPI saves the transcript, indexes Codex history and HAPI messages, verifies the archive and opens the copy. **Close** minimizes the meter. Use **View fork progress** in the source chat to return. After a reload in the same tab, choose **View progress** when prompted.

Try asking the archive *“Find the earliest decision about offline tile size. Quote the saved answer and identify the tool result that supports it.”* The model gets selected excerpts. Material missing from both histories cannot be recovered. [Archive retrieval and troubleshooting](docs/guide/deepseek-archive.md)

### Control replies and see the queue

![Reply limit set to 32K, with two of three HAPI lanes occupied, one queued and a waiting timer.](assets/tour/lanes.png)

**Reply limit** applies per conversation on the next model request. Choose 8K, 16K, **32K** (default), 64K or 128K. The adapter adjusts the timeout. A higher output cap still shares the model’s context window with input.

**HAPI lanes 2/3** means two model requests are admitted across chats. **Waiting for Spark** means the adapter is waiting for capacity. **Generating** marks an active request to the model. [Timing, capacity and parallel work](docs/guide/deepseek-archive.md#reply-limits-in-hapi)

## Follow subagents

Click the circles beside **Subagents** in any chat. Select an assignment to see its status, trace, tool calls and result when the agent reports them. The selection stays open as work finishes. Use **Load earlier** if the assignment predates the loaded messages.

![The Subagents panel shows one waiting, one running and one finished. The selected offline route check includes its assignment and the live trace.](assets/tour/agents.png)

Try this in a Codex chat with delegation enabled.

> Use two read-only subagents in this project. Have one check how offline map tiles expire and the other find missing mobile tests. Wait for both, then give me one prioritized list with file paths. Leave files unchanged.

The DeepSeek adapter supports both Codex collaboration tool formats. A parent and two children can share up to three inference lanes when capacity allows. The circles track assignments, so their count can differ from the number of model requests. Each child needs a self-contained assignment.

## Steer DeepSeek Harness

![A queued message asking the agent to check the 10 MB limit. The Steer button appears beside the message.](assets/tour/steer.png)

With the [DSH steering overlay](tools/dsh-steer/README.md), queue a correction during a turn and press **Steer**. Keep the same model and reasoning settings. A running tool can finish before DSH reads the correction at the next model step. Compatible workers and models also accept image corrections. If **Steer** is unavailable, check for an approval card or let the message run from the queue. If delivery is uncertain, check the thread before retrying.

<p align="center"><img src="assets/tour/permissions.png" width="610" alt="DSH Permissions with Auto Edit selected, a sandbox reminder and Apply now."></p>

Open the **gear beside the message box → Permissions**. For example, choose **Auto Edit → Apply now** to allow recognized edits while shell commands still ask. **Custom** separates reads, edits, basic shell commands, Git and SSH. When a sandbox change requires a restart, choose **Apply when idle**. Pending approval cards still need a decision.

**Full YOLO** allows commands outside the sandbox without approval. All other modes ask before sandbox exceptions. [Compare all seven permission modes](docs/guide/agents.md#deepseek-harness)

## Tune the workspace

| Make room for more chats | Check the computer doing the work |
| --- | --- |
| ![Aa Font panel with separate sliders for the chat, chat list, row spacing, interface, code, line spacing, message spacing and reading width.](assets/tour/reading.png) | ![System monitor showing CPU, memory and disk gauges, recent activity, memory categories and available space on the home volume.](assets/tour/resources.png) |
| Open **Aa Font**. Keep **Chat list** at 15 px and slide **Chat list spacing** down to 6 px, or try 3 px for a denser list. Adjust text, code, line height, message gaps, width and interface scale separately. **Reset** restores defaults in this browser. | Click a computer’s **CPU / RAM / Disk** card to open **System monitor**. Switch between 5 and 15 minutes, compare average and peak usage, and check free space before a large import. Look for **Live** and the sample time. |

**Keep chat names stable.** Under **Settings → General → Agent session titles**, use **Name once** to preserve imported titles, manual names and the first title an agent supplies. You can rename a chat yourself.

**Change a Codex login in the same workspace.** Sign in on the host and wait for the confirmation in HAPI. Eligible HAPI-managed workers pick up file-backed ChatGPT logins once their chats, subagents and queues are idle. [Supported logins and exceptions](docs/guide/codex-shared-sessions.md#automatic-account-switching-in-this-fork)

## Build this fork

Use **Bun 1.4.4**. Build the hub, runner and bundled web client from the same checkout. Upstream packages and the hosted web app follow upstream releases.

```sh
git clone https://github.com/themightyikari/hapi.git
cd hapi
bun install --frozen-lockfile
bun run build:single-exe
```

For a fresh Apple silicon setup, run these commands from the checkout in **two terminals**. On other targets use the corresponding binary under `cli/dist-exe/`.

```sh
# Terminal 1
HAPI_NATIVE_HANDOFF=1 ./cli/dist-exe/bun-darwin-arm64/hapi hub

# Terminal 2
HAPI_NATIVE_HANDOFF=1 ./cli/dist-exe/bun-darwin-arm64/hapi runner start
```

Open the URL printed by the hub and authenticate. Install the agents you use on each runner host. Connect additional [runners](docs/guide/installation.md#runner-setup) to the same hub. For existing installations, back up the database and native histories and let jobs finish before upgrading.

<details>
<summary><strong>Use the same dashboard from a phone</strong></summary>

Connect your phone to a trusted private network such as Tailscale and open the authenticated hub URL. Keep the hub and the computer hosting the agent online. You can add the [web app to your home screen](docs/guide/pwa.md). Native clients have their own feature sets.

<p align="center"><img src="assets/tour/phone.png" width="310" alt="Phone browser showing the Codex chat with Subagents, Send back to Codex, Fork to DeepSeek and Aa Font."></p>

</details>

**Privacy.** Keep tokens, provider settings, archives and backups private. Expose only the authenticated hub over your [private connection](docs/guide/installation.md). The DeepSeek adapter stays on loopback. Use a trusted inference server because prompts can include code, tool results and history.

[All agents](docs/guide/agents.md) · [How HAPI works](docs/guide/how-it-works.md) · [Shared Codex sessions](docs/guide/codex-shared-sessions.md) · [Native apps](docs/guide/native-apps.md) · [Voice](docs/guide/voice-assistant.md) · [FAQ](docs/guide/faq.md)

Built on [HAPI by tiann and contributors](https://github.com/tiann/hapi). HAPI means “哈皮”, a Chinese transliteration of [Happy](https://github.com/slopus/happy). [License](LICENSE)
