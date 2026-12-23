# Native DSH steering

The optional Cordis overlay wraps DSH's ACP stream. It forwards standard messages
to DSH and adds a private `_hapi/steer` request on the same stdio connection.
The request calls the active agent's `steer()` method. The model reads the
correction on its next step. A tool or model step already in progress can finish.

The fork enables **Steer** during a remote prompt only when the ACP worker
advertises `hapiDshSteer: 1`. Queue a short correction and select **Steer**.
Keep the same model and reasoning effort. The updated CLI and overlay also
support PNG, JPEG, WebP and GIF corrections when DSH advertises inline images
and `hapiDshSteerImages: 1`. HAPI checks upload ownership and reads all the
images before sending anything. DSH stores the images as native attachments.
If any image cannot be prepared, the correction stays queued. A text correction
can also steer an image turn without resending the earlier images.
Use the normal queue for slash commands and model changes. Resolve pending approvals first.
An accepted correction has entered DSH's inbox. Cancelling the turn before
the next step can clear that inbox. If delivery is uncertain, check the chat
before manually retrying.

## Test before enabling Sandbox changes

The same overlay advertises `hapiDshPermission: 1`. When an idle worker
restarts, DSH replays its stored permissions. An environment variable alone
cannot change them. The private `_hapi/permission` request applies the
worker's launch preset using DSH's native permission service, flushes it and
checks the resulting sandbox and approval policy. HAPI waits for this
acknowledgement before marking a switch complete. If the requested preset
fails it attempts to restore the original one. Use the matching overlay and
CLI together. A worker with only the older steering extension cannot switch
sandboxes.

HAPI treats a tool's sandbox exception as a manual request in every mode
except Full YOLO. A one-time exception allows the specific operation to
exceed the chat's normal sandbox. The overlay forwards the native reason
to the permission card.

## Test before enabling

Tested on macOS with DSH 0.2.0-rc.2. Use the directory that contains
`node_modules/@deepseek-ai/dsh-acp`, `@deepseek-ai/dsh-llm` and
`@agentclientprotocol/sdk` from the same installation as the `dsh` on PATH.
The tests use Python 3, zstd, the DSH executable and, for the second test, Bun
and the fork's installed CLI dependencies. Run from the repository root.

```sh
export HAPI_DSH_RUNTIME="/absolute/path/to/runtime"
python3 tools/dsh-steer/smoke.py
HAPI_TEST_BUN="$(command -v bun)" python3 tools/dsh-steer/smoke.py
```

Both tests create a temporary DSH home and a loopback model. The first
checks the protocol, duplicate requests, wrong-session rejection and late
delivery. The second uses HAPI's real queue, steering handler and ACP client
with a local stand-in for hub receipts. Each checks the native transcript for
one completed turn, two steps and one persisted correction.

## Enable for a new worker

Use matching builds of this fork's CLI, hub and web app. Leave active workers
alone. Put a private YAML file outside the project in a directory controlled
by the worker owner. Use the absolute path to the trusted plugin and copy the
provider and model IDs from the existing ACP profile. The example uses the
local DeepSeek 1214 profile.

```yaml
- id: acp
  disabled: true
- insert:
    - id: hapi-acp
      inject: [acpAppStartup]
      name: "/absolute/path/to/hapi/tools/dsh-steer/plugin.mjs"
      config:
        provider: deepseek1214
        model: DeepSeek-V4.1-Flash-1214
```

Set `HAPI_DSH_RUNTIME` and `HAPI_DSH_ACP_CONFIG` (the absolute YAML path)
in the environment launching the new HAPI worker. Use the normal `hapi dsh`
entry point. A custom `HAPI_DSH_ACP_COMMAND` or `HAPI_DSH_ACP_ARGS_JSON`
overrides the default launch path. If using an existing overlay, preserve
its other configuration and include this insertion in the worker-specific copy.
Do not edit the global DSH profile. Check the native session ID before
resuming an existing chat after its previous worker is idle and closed.
Alternatively, place the overlay at `$HAPI_HOME/dsh-steer/steer.yml` (default
`~/.hapi/dsh-steer/steer.yml`) and symlink its sibling `runtime` to the
DSH runtime directory. Explicit ACP environment settings take priority.
New workers discover this file without a runner restart. Remove the overlay
from that path or restore the previous launch environment to disable steering
for future workers. Steering-enabled workers refuse to start a blank chat if
the original native session cannot be resumed.
