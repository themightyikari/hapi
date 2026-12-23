---
description: "Import Claude Code, Codex, DSH, Cursor, OpenCode and Pi conversations started outside HAPI and continue them from the web app."
---

# Import local sessions

Conversations you had with an agent **outside** HAPI — in a plain terminal, before you installed HAPI, or on another tool that shares the agent's history — can be imported into HAPI and continued from the web app.

Importing copies the native transcript into the hub as a HAPI session on the machine that owns it. The original history on disk is not modified. Cursor is the exception: import verifies the ACP store (and may transplant a legacy chat), then attaches a HAPI row; scrollback comes from ACP resume.

## Import from the sidebar

Use **Import** above the session list to browse one connected runner at a time. The runner needs access to the local account that owns the history. A Tailscale connection alone cannot list chats. The device you select stays selected even if it goes offline during review.

1. Pick the computer. Choose **Codex**, **Claude Code** or **DSH**. The installation check tells you whether the runner can launch the agent. Saved history may still be visible if the executable is missing.
2. Search by title, folder or ID. Finish work and close the native thread before continuing. Keep the project in a directory the runner can access.
3. Select one result. Verify the device and path. The source size is an estimate. Indexes, compression and filtering affect the final disk space.
4. Choose **Import into HAPI**. If the dialog reports a change, go back, refresh and select the result again. For **In HAPI** rows, **Open in HAPI** takes you to the existing session.
5. Choose **Reopen** if needed. Check the latest saved reply before sending new work.

The **New session** picker described below also supports other agents and batch imports. The sidebar path uses the computer you choose.

## Native handoffs

Use a handoff to continue the **same native thread** on its original computer. HAPI keeps a readable copy while input is paused. A [DeepSeek fork](./deepseek-codex-lab.md) has its own native thread. Sending it back continues the child. The native Codex profile needs the same custom provider. Archive search tools stay with HAPI.

### Enable the feature

- Build the [fork](https://github.com/themightyikari/hapi#build-this-fork) for the hub and each participating runner. Set `HAPI_NATIVE_HANDOFF=1` in their startup environments **before** starting the hub, runner and workers. On an existing installation, back up history and wait for idle before replacing processes. A browser reload cannot update an older worker.
- Follow [runner setup](./installation.md#runner-setup) to connect each device under the same namespace. The runner can use the local Tailscale device name. To override the label, set `HAPI_TAILSCALE_DEVICE` on that host. This label does not grant access.
- On macOS, use the signed-in graphical user. Codex needs a reachable local desktop daemon. Claude Code and DSH use Terminal. Check that the runner can launch the appropriate CLI, open the project folder and access the saved transcript. Review any macOS folder or Terminal automation prompts on that device.
- For DSH, first verify that the CLI and ACP worker share the same persistent profile and native session store. Only then set `HAPI_DSH_SHARED_PROFILE=1` for the runner. It needs `$DSH_HOME/profiles/acp/package.json` (default home `~/.dsh`) and a runtime with `@deepseek-ai/dsh-headless`. Set `HAPI_DSH_RUNTIME` to its absolute runtime directory if it differs from `$HAPI_HOME/dsh-steer/runtime`. See the [DSH setup notes](./agents.md#deepseek-harness).
- On a guided Windows or Linux runner, keep the native CLI on the runner’s path. Use the command and working directory shown after release. DSH also needs this fork’s `hapi` executable on the terminal’s path.

### Try a round trip

1. Start a disposable chat on the runner. Ask it to remember **blue trail**. Wait for the reply and check the device in the header.
2. Choose **Send back to** the displayed app. Confirm the target. If the chat is working, **Send back when finished** waits for idle. **Cancel handoff** cancels the wait. A waiting request expires after 24 hours and can clear earlier if the worker changes.
3. Verify the original exchange in the native app. On a guided device choose **Copy command** and run it in the folder shown. Ask the agent to repeat the phrase and add **north gate**.
4. Finish the turn and close the native thread. Leave the other chats alone. In HAPI, open **Chat devices**, search for the title or computer and choose the chat. For a guided handoff, confirm that you closed the client.
5. Click **Bring back to HAPI**. Check both replies before continuing. Codex on Mac can keep a thread loaded after you switch views. Keep the dialog open for up to two minutes while it checks for release.

Codex checks the saved turn, Claude Code resumes its transcript, and DSH brings back saved conversation text only. DSH tool events and attachments stay in DSH. HAPI-only names, drafts and approval state stay in the hub.

| What you see | What to check |
| --- | --- |
| No handoff action | Confirm the matching build and feature flag on the hub and original runner. Reopen an eligible session in HAPI. It needs a verified native ID and a HAPI-controlled worker. A locally controlled or attached desktop session already has an owner. |
| Waiting for idle | Check turns, queued work, pending approvals, steering, jobs and permission changes. A dependent SSH or compute process can block release. |
| Device offline | Reconnect the original runner and confirm the same user, project and history are available. |
| Check ownership | Inspect the original computer first. If the native app still has the thread, let it finish and close that thread. Choose **Check ownership** before retrying. Avoid opening a second writer. |
| DSH unavailable | Confirm the shared profile, headless runtime and saved session ID. A locked, incomplete or unsupported transcript cannot be resumed safely. |

## Supported agents

| Agent | Reads history from | Imported session lands as |
|-------|--------------------|---------------------------|
| Claude Code | `~/.claude/projects/` (or `$CLAUDE_CONFIG_DIR/projects/`), including subagent transcripts | Archived |
| Codex | `~/.codex/sessions/` (or `$CODEX_HOME/sessions/`) | Imported |
| DeepSeek Harness (sidebar) | Completed v4 transcripts under `$DSH_HOME/sessions/` or `~/.dsh/sessions/` | Saved text with a confirmed native ID for resume |
| Cursor | `~/.cursor/acp-sessions/` and legacy `~/.cursor/chats/` (ACP verify required) | Imported |
| OpenCode | `opencode.db` under `~/.local/share/opencode` (or `$OPENCODE_HOME`, `$XDG_DATA_HOME/opencode`) | Archived |
| Pi | `~/.pi/agent/sessions/` (or `$PI_CODING_AGENT_DIR/sessions`, `$PI_CODING_AGENT_SESSION_DIR`) | Archived |

Claude, Codex, OpenCode and Pi go through one message-backfill import pipeline on the hub. Cursor uses the same discovery REST pair and machine selection, but prepare/verify is Cursor-specific. DSH uses the handoff-enabled sidebar path described above.

## Importing from the web app

1. Open **New session** and pick the machine and agent (Claude, Codex, Cursor, OpenCode or Pi).
2. Below the agent picker, find **Import \<agent\> history** and choose **Choose history**.
3. The dialog lists the most recent local sessions on that machine, newest first. Filter by working directory or search by title, prompt, path or ID. Sessions already in HAPI are marked **Imported** (for Codex, this badge is remembered by the browser that imported them).
4. Select one or more sessions:
   - **One selection** becomes the session to continue: press **Import** and the dialog closes with that session selected in the form. Adjust model / effort / permission mode, then create the session. HAPI imports the transcript (or, for Cursor, verifies ACP and attaches), applies your settings, and opens the session ready for the next message.
   - **Several selections** are imported right away when you press **Import**, without opening any of them. A toast reports how many succeeded, and the sessions appear in the session list.

::: warning Close other copies first
Several processes can open the same native session. Before continuing an imported session in HAPI, close or reload any other Claude / Codex / Cursor / OpenCode / Pi process that has it open, so the two do not write diverging histories.
:::

The iOS and Android apps do not have an import picker. Sessions imported from the web appear in their session lists like any other.

## Machine selection

The New session picker uses the following precedence to choose a runner. The sidebar Import flow stays on the selected device.

1. The machine selected in the New session form, if it is online
2. Otherwise, the one online machine whose workspace roots contain the requested directory
3. Otherwise, the first online machine

If no machine is online the import fails with *No online machine available*. Codex, OpenCode and Pi import also work with older runners through their previous per-agent path; Claude and Cursor import need a current runner that advertises `local-session-import`, and an older one reports that the runner does not support local history import — upgrade HAPI on that machine and restart the runner.

## Importing again (deduplication)

Importing the same native session again does not create a duplicate. HAPI finds the session it already created (by the native session ID, including Claude's rotated IDs after a resume) and appends only the messages that are new since the last import. The result is one of:

| Result | Meaning |
|--------|---------|
| Created | First import; a new HAPI session |
| Updated | New native messages were appended |
| Unchanged | Nothing new to add |

Messages you sent from HAPI after the import stay in place — re-importing merges, it never replaces. A HAPI rename of the session is also preserved.

An import is refused when:

- **The HAPI session is active** and the native history has new messages. Stop the HAPI session first; HAPI never interleaves imported messages into a live session.
- **The native history diverged** from what was imported (for example, it was rewound or edited elsewhere). Review the session before continuing; Pi marks such sessions **Needs attention**. For Codex, the existing session on that machine is left unchanged; to import the new history as a separate session, delete the existing one first.
- **The session already lives in HAPI.** A conversation that was started in HAPI has nothing to import.

Concurrent imports of the same native session run one after another, so the second sees nothing new.

The session list distinguishes identical native IDs on different machines.

## Limits

- The picker lists at most the **200** most recent sessions per agent on a machine.
- One import request accepts at most **200** sessions; more is rejected.
- For Codex, a batch stops at the first failed session. For Claude, OpenCode and Pi, failures are reported per session and the rest continue.
- A forked Codex session is imported with the history it inherited from its parent sessions (including archived ones). If a parent's file is gone, is shorter than when the fork was made, or belongs to a different working directory, that session is not imported (*transcript not found*) rather than imported with only its tail.
- Token usage recorded in imported transcripts is not counted in the [token usage dashboard](./usage-and-quotas.md#token-usage-dashboard).

## Codex: import vs. shared sessions

Import copies Codex history from disk into a new HAPI session. To share one live Codex execution between the official terminal UI and HAPI clients, use a shared session instead (`hapi codex`, `hapi resume`, `hapi codex resume`). See [Codex shared sessions](./codex-shared-sessions.md).

## Related

- [Supported agents](./agents.md)
- [Session list](./session-list.md)
- [Codex shared sessions](./codex-shared-sessions.md)
