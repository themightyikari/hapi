# Large Codex conversations in DeepSeek

First, [configure the Mac runner and local adapter](./deepseek-codex-lab.md).

Use **Searchable archive** when a Codex chat has been compacted, contains interrupted turns, or is too long for a single model request. Keep the original chat as your primary record. Each archive is a separate point-in-time copy with its own conversation going forward.

## Make a copy in HAPI

1. Let the source chat finish its turn. Leave it idle until HAPI opens the copy.
2. Open the original chat and choose **Fork to DeepSeek** in its header. The **⋮** menu also offers **Fork with DeepSeek 1214** on eligible sessions.
3. Select **Searchable archive**. Check the snapshot size and available space when shown. Allow additional room for the search index and HAPI history. Select **Create archive copy** once.
4. Follow the five stages below. If macOS asks for access to the project folder, allow the HAPI request on the Mac.
5. Check that the new chat shows **Searchable archive** and an entry count. **View original** opens the source in another tab.

If the archive option is missing on a supported Codex chat, reload the page and check that the updated Mac runner is connected.

## Read the progress bar

| Stage | What the counter measures |
| --- | --- |
| 1. Save | Waiting for the Mac, then bytes of the Codex transcript copied |
| 2. Index Codex | Transcript bytes scanned and searchable entries found |
| 3. Index HAPI | Message rows processed out of the source total |
| 4. Verify | Checks on the snapshot and source data |
| 5. Open | Waiting for the new Codex chat to be ready in HAPI |

Percentages refer to the current stage. A stage can take longer than the others. The timer measures elapsed time. After 30 seconds without a new counter update, the dialog tells you it is still checking the same request.

Close the progress dialog to minimize it. Use the floating DeepSeek button or **View fork progress** in the source header to expand it. After a reload in the same tab, return to the source, choose **Fork with DeepSeek 1214**, then **View progress**. If the hub restarted or you switched browsers, check for a completed archive in the chat list before starting a second copy. If verification fails, check Mac disk space and confirm the original is idle.

## Ask about older work

The copy starts in read-only mode with recent excerpts and a command for looking up earlier messages, tool calls and results on the Mac. The first screen may look sparse. Try asking the following.

> Search the archive for the earliest decisions about the slides. Read the surrounding messages, compare those decisions with the latest revision, and cite the record IDs. Flag any gaps.

The Mac saves the available Codex transcript and HAPI message rows. The searchable text index can contain overlapping entries from both. The Spark receives selected context when you chat. The 524,288-token window still limits each request, so ask for targeted searches when exact details matter.

The archive does not reconstruct material already absent from both sources. Embedded binary data is not searchable text. External files and linked media still depend on the original project and storage. Back up those files separately. Later messages in either chat stay in that chat.

## Reply limits in HAPI

Open a DeepSeek-backed Codex conversation and use **Reply limit** under the header. A change is saved for that thread on the Mac and applies to the next model request, including the next tool follow-up. HAPI reads the same preference on other browsers. The standalone DSH runner has its own settings.

| Reply limit | Maximum requested tokens | Bridge response timeout |
| --- | ---: | ---: |
| 8K | 8,192 | 15 min |
| 16K | 16,384 | 20 min |
| 32K (default) | 32,768 | 30 min |
| 64K | 65,536 | 60 min |
| 128K | 131,072 | 120 min |

The model can finish early. Input and output share the Spark context window. Raising the reply limit does not increase the input budget. The timeout is the upstream socket timeout and does not guarantee completion.

## Parallel work on Spark

**HAPI lanes 2/3** means the adapter has admitted two model requests across all chats. The limit is the smaller of three and the server's advertised batch size. The meter counts admitted requests, including prefill time. Idle network connections and tools working between model calls do not count as HAPI requests. A separate Spark client can use capacity too.

For independent work, try a prompt like this.

> Use two read-only subagents. Have one check test coverage and the other trace the error path. Review the implementation yourself, wait for both results and combine the findings. Do not edit files.

The bridge uses the collaboration tools Codex advertises on each request. This lets an existing Desktop fork and a new CLI session use different protocols side by side. It forwards the client’s parallel tool setting and can return two spawn calls together. Give each child a self-contained task with a working directory. Children inherit the model, start without a copy of the parent’s conversation and cannot spawn more agents through the bridge.

| Codex tools | How the parent delegates | How results arrive |
| --- | --- | --- |
| V1 · `multi_agent_v1` | Send a message and keep the returned agent ID. | Wait for the selected IDs. A wait can return one result at a time. |
| V2 · `collaboration` | Give each task a unique lowercase name and a message. The bridge sets `fork_turns` to `none`. | Wait for mailbox activity without a target list. Check the incoming reports for each task. |

The lane meter shows model requests across chats. To verify delegation in one conversation, look for successful `spawn_agent` calls and child results. The model still decides whether to use tools. Delegation consumes extra tokens and may offer little benefit on sequential tasks.

**Waiting for Spark** means the request is queued locally. The adapter checks health before admission, waits up to ten minutes and defers to warmup, queued Spark work and unexpected connections. Before the first request, a connected but idle client must show zero prefill, decoding and waiting for 12 seconds with spare capacity. The health check is a snapshot. It cannot reserve capacity against another client arriving concurrently. **Generating** means a model request started. If a request times out, inspect any previously executed commands before continuing.

The co-located hub and Mac adapter share `~/.hapi/deepseek1214/replies/<codex-thread-id>.json`, temporary activity records under `progress/` and aggregate counts in `lanes.json`. The web app hides samples older than 20 seconds. Use the [complete adapter file list](./deepseek-codex-lab.md#install-the-adapter) when updating HAPI.

## Mac storage and troubleshooting

Each copy lives in `~/.hapi/deepseek-archives/<new-session-id>/`. Treat this folder as private. It can contain sensitive messages and tool output. Keep it with the HAPI data if moving the setup to another Mac. The manifest records the source thread, byte count, checksum and record counts.

From inside that folder, use these read-only commands to check the archive locally. Replace the example word and record numbers with your own.

```sh
/usr/bin/python3 -I history.py stats
/usr/bin/python3 -I history.py search slides
/usr/bin/python3 -I history.py around 42
/usr/bin/python3 -I history.py read 42
```
