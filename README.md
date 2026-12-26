# awsl-pi-bot

[![Image build](https://github.com/awsl-project/awsl-pi-bot/actions/workflows/image.yaml/badge.svg)](https://github.com/awsl-project/awsl-pi-bot/actions/workflows/image.yaml)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

Run a [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) agent behind your own chat client, webhook or messaging adapter. One container can serve multiple workspaces, each with its own credentials, sessions, memory and tools.

**[Quick start](#quick-start) · [API](#api) · [Workspaces](#workspaces) · [Tools](#tools) · [Build](#build)**

## Quick start

You need Docker and an OpenAI-compatible Chat Completions endpoint. The [GHCR image](https://github.com/awsl-project/awsl-pi-bot/pkgs/container/awsl-pi-bot) runs on Linux AMD64 and ARM64.

### 1. Set credentials

Replace the example URL and model ID. The agent uses `API_KEY` to call the model. Your client uses `BOT_TOKEN` to call the agent.

```bash
export MODEL_BASE_URL="https://api.example.com/v1"
export MODEL_ID="your-model"
read -rsp "Model API key " API_KEY && echo
export API_KEY
export BOT_TOKEN="$(openssl rand -hex 32)"
```

### 2. Start the service

```bash
docker run -d --name pi-bot \
  -p 127.0.0.1:8080:8080 \
  -e MODEL_BASE_URL -e MODEL_ID -e API_KEY -e BOT_TOKEN \
  -v pi-data:/data \
  ghcr.io/awsl-project/awsl-pi-bot:latest
```

This starts a single workspace with a `chat` session and the built-in `emit_message`, `read`, `write` and `edit` tools. Files stay in a private root under `/data/workspace`. Shell access is disabled by default. The named volume keeps conversation state and memory across container replacements.

### 3. Send a message and wait for the answer

```bash
api=http://127.0.0.1:8080/v1
auth="Authorization: Bearer $BOT_TOKEN"

curl -fsS "$api/messages" -H "$auth" -H 'Content-Type: application/json' \
  -d '{"id":"demo-1","session":"chat","text":"What is 17 times 3?"}'

curl -fsSN "$api/tasks/demo-1" -H "$auth" -H 'Accept: text/event-stream'
```

The first call acknowledges the request. The second streams any intermediate messages followed by the final result. A simple question usually produces just one event.

```text
id: 1
event: final
data: {"type":"final","seq":1,"id":"demo-1","status":"completed","answer":"51"}
```

## API

Authenticate every request with the workspace bearer token, including the WebSocket handshake. Use TLS when exposing the API outside a trusted network.

| Endpoint | Behavior |
| --- | --- |
| `POST /v1/messages` | Submit `id`, `session` and `text`. A new request returns HTTP 202. |
| `GET /v1/tasks/{id}` | Read the task status, intermediate `messages` and final `answer`. Use `Accept: text/event-stream` to follow the task. |
| `DELETE /v1/tasks/{id}` | Cancel a queued or running task. Requires `interrupt`. |
| `WS /v1/ws` | Send the same JSON as the POST endpoint. Receive an `ack`, zero or more `message` frames and a `final` frame for each accepted request. |

### Silent completion

Add `stay_silent` to a session's tool list or to `subagent.tools` to allow silent completion. This built-in tool uses Pi Durable's termination control. Call it alone when no public reply is appropriate. An entirely silent run returns `status: "completed"`, `silent: true` and an empty `answer` over HTTP, SSE and WebSocket. When delegated tasks finish together, only their nonempty replies are joined. Previously published messages remain visible.

### Multiple messages per request

For a four-part response, the model can call `emit_message` three times and give the fourth part as its final answer. The client receives each message as soon as Pi Durable commits it. The model decides when to use the tool. Regular answers can skip it. The tool is available in the main chat and sessions that inherit its tools. Restricted secondary sessions and delegated tasks do not get it.

A WebSocket client might receive these frames for one request.

```jsonl
{"type":"ack","code":202,"id":"steps"}
{"type":"message","id":"steps","seq":1,"text":"Step 1 is complete."}
{"type":"message","id":"steps","seq":2,"text":"Step 2 is complete."}
{"type":"message","id":"steps","seq":3,"text":"Step 3 is complete."}
{"type":"final","seq":4,"id":"steps","status":"completed","answer":"Step 4 is complete."}
```

Deliver each `message.text` and then the completed `final.answer`. Earlier messages remain visible if the task fails or is cancelled. Tool arguments, raw tool results and model reasoning are excluded from the feed. Each request allows up to 32 intermediate messages of 8,192 characters each.

- **HTTP polling** returns `messages` as an array of `{seq, text}` pairs. Use `?after=2` to skip the first two messages. Read any remaining messages before handling the terminal status.
- **SSE** uses the same message and final frames with the sequence as the event ID. Resume with `Last-Event-ID` and close the stream on `final`.
- **WebSocket** clients can resubmit the same request to replay it. Deduplicate by workspace, request ID and sequence number. Disconnecting leaves the task running.

### Ordering and retries

Requests in one session run in order. Separate sessions can progress concurrently. Reusing an ID with identical input returns the existing task. Changing its input returns HTTP 409.

| Message mode | When the session is busy |
| --- | --- |
| `queue` (default) | Wait in FIFO order. A full queue returns HTTP 429. |
| `reject` | Return HTTP 409 immediately. |
| `interrupt` | Set `target` to the active request ID to cancel it and run next. Requires `interrupt`. |

A task moves from `queued` to `running` and ends as `completed`, `cancelled` or `failed`.

## Workspaces

Pass a YAML file to replace the default configuration. Each workspace has a unique token and separate directories. Sessions in the same workspace share long-term memory.

```mermaid
flowchart LR
    C[Client or channel adapter] <-->|HTTP / SSE / WebSocket| A[Agent API]
    A -->|Token A| W[Workspace A]
    A -->|Token B| X[Workspace B]
    W --> S[(Sessions and memory A)]
    X --> T[(Sessions and memory B)]
    W --> M[Allowed MCP tools]
    X --> R[Optional execution environment]
```

Save this example as `service.yaml` and replace the model settings.

```yaml
listen: {hostname: "0.0.0.0", port: 8080}
workspaces:
  - id: example
    tokenEnv: BOT_TOKEN
    session: chat
    model:
      id: your-model
      baseUrl: https://api.example.com/v1
      keyEnv: API_KEY
    paths:
      agents: /opt/defaults/AGENTS.md
      archive: /opt/defaults/archive.md
      memory: /data/example/memory
      state: /data/example/state
    permissions: [interrupt, create_session]
    commands: [/help, /status, /new, /compact, /model]
```

```bash
docker run -d --name pi-custom \
  -p 127.0.0.1:8081:8080 -e API_KEY -e BOT_TOKEN \
  -v "$PWD/service.yaml:/config/service.yaml:ro" -v pi-custom-data:/data \
  ghcr.io/awsl-project/awsl-pi-bot:latest /config/service.yaml
```

- **Images** — Set `model.imageMaxSide` to a positive pixel limit such as `4096` for a vision-capable endpoint. Configure `fallback.imageMaxSide` separately. MCP tools can return PNG, JPEG, GIF and WebP image blocks directly, including mixed text and images. This works without file access. Workspace files still require an execution environment and permission to use `read`. Pi rejects oversized images without resizing them. Omit the setting for text-only models.
- **GIF input** — Native `read` and MCP tools keep the original GIF in the workspace cache. A separate process renders a PNG for the model. Previews run one at a time to bound memory use. For animations the agent samples up to six frames by playback time, including the first and last frames, and arranges them in reading order. The preview is scaled down when needed. Invalid GIFs and those exceeding the decoding budget produce a text notice so the agent can request a smaller image.
- **Image history** — The model sees the latest batch of tool images together. Earlier tool images from the same user turn stay visible while the combined Base64 data fits Pi's default single-image budget (4.5 MiB). Older images become text markers in outgoing requests. Tool arguments, file paths and surrounding text remain available, so the agent can reread a file if needed. The provider receives the original bytes for each included image.
- **Image storage** — Each workspace caches tool images under `paths.state/images`, keyed by SHA-256. SQLite stores references. Back up the entire state directory before upgrading. On startup, the agent moves existing inline images out of session entries one entry at a time. Older binaries cannot resolve these references. SQLite can reuse the freed pages, so the database file may keep its original size.
- **Cache expiry** — At startup and daily, the agent removes cached copies last written more than seven days ago. Source files and memory archives are untouched. If an image is missing, the model receives a text marker and can request the original again.
- **Instructions** — Mount a separate `AGENTS.md` for each workspace. Relative instruction paths resolve from the YAML file's directory.
- **Storage** — Keep writable paths separate and accessible to UID 1000, GID 1001. SQLite stores session history and the request queue under `state`.
- **Working directory** — `execution.cwd` is interpreted inside the workspace sandbox. Keep the existing data mounts when upgrading. Replace external execution sockets with the slot configuration below.
- **Restart behavior** — Set `cancelOnRestart: [recovery]` to cancel queued and running requests in the named sessions on startup. Completed requests and history are retained. Other sessions resume normally. Use a new request ID to retry a cancelled request.
- **Compaction** — An optional workspace `compaction` block passes Pi Durable's token policy to the harness. For an 800,000-token window, `{ reserveTokens: 640000, backgroundTokens: 32000, keepRecentTokens: 20000 }` starts background summarization above 128,000 tokens and waits for it above 160,000. The blocking threshold equals the context window minus `reserveTokens`. The background threshold is `backgroundTokens` below that. Set `backgroundTokens` to zero to disable background summarization. The runtime aims to retain `keepRecentTokens` of recent conversation verbatim. Omit the block to use the runtime defaults. Both model windows must accommodate the policy.
- **Memory** — The agent reads `MEMORY.md` from the memory directory and archives each idle session once after 15 minutes by default. Set `idleArchiveMinutes` to a positive integer per workspace to change this delay. The agent checks once a minute and starts counting again when a turn finishes. The archive prompt also supplies the summary for native compaction. Set the workspace field `summaryToolChars` to limit the characters per tool result sent for summarization. Omit it for full text. The transcript keeps the original results. If summarization fails, the archive keeps the unabridged text in `history.jsonl`.

## Tools

A workspace can group related read-only searches by source. For example, two tools sharing a quota can use the following policy.

```yaml
searchGroups:
  - tools: [catalog_search, catalog_lookup]
    limit: 2
    stopOnError: true
```

Within one Pi run, the first search in each group may execute in each model round. Repeated successful calls with identical arguments are blocked. The optional `limit` counts successful calls across the group, including pages. With `stopOnError`, a tool failure stops further calls to the group for this run. Keep polling, freshness checks and unrelated sources outside the group. Tool permissions still come from the workspace and session.

Add an `mcp` list to a workspace to expose selected tools through tool search.

```yaml
mcp:
  - name: catalog
    transport: http
    url: https://tools.example.com/mcp
    tokenFile: /run/secrets/catalog
    allow: [lookup_item, check_stock]
```

| Capability | Setup |
| --- | --- |
| MCP | Use Streamable HTTP, SSE or stdio. Authorize each workspace on the server. Stdio commands run with the agent's privileges. |
| Background work | Configure `subagent.tools` and `subagent.instructionsFile` to delegate work while the main session continues. |
| Native file and shell tools | Assign one sandbox slot per workspace. The image includes the matching upstream `pi-env` binary. |

See the [configuration schema](src/config.ts) for session allowlists, fallback models, execution permissions and timeouts.

### Shared plugins

Declare trusted MCP stdio commands once at the top level. The agent launches one process per plugin and shares its connection across authorized workspaces. The image includes the Bun runtime for trusted TypeScript plugins. A channel can submit messages to the loopback API with its workspace token. Store tokens in mounted files. Keep stdout for MCP and log to stderr.

```yaml
plugins:
  catalog:
    command: bun
    args: ["/plugins/catalog.ts"]
    env: {CATALOG_URL: "https://catalog.example.com"}
```

Add the following block to each authorized workspace.

```yaml
mcp:
  - name: catalog
    transport: plugin
    allow: [lookup_item]
```

The agent sets `awsl.dev/workspace` in MCP request metadata for discovery and calls. Calls also include `awsl.dev/requestId`. Check both the workspace and its permissions in the plugin. A plugin has the agent's filesystem privileges. If it exits unexpectedly, the agent exits so the container restart policy can recover both.

### Workspace sandboxes

For shell access, add this block to one workspace in the custom configuration.

```yaml
execution:
  slot: 1
  cwd: /workspaces/example
  allow: [read, write, edit, bash]
```

Use one slot from 1 through 8 per shell workspace. Mount exactly one data directory under each slot. Prepare the workspace and its `memory` directory with group 1001 and mode 0770. To let the agent and native tools use the same memory, mount that directory at the configured `paths.memory` as well. Add these flags to the custom Docker command before the image name.

```bash
  --read-only --security-opt no-new-privileges \
  --cap-drop ALL --cap-add SYS_CHROOT --cap-add SETUID --cap-add SETGID \
  --tmpfs /run/pi:mode=750,gid=1001 --tmpfs /tmp \
  --tmpfs /jails/1/tmp:mode=770,gid=1001,size=64m \
  -v "$PWD/example:/jails/1/workspaces/example" \
  -v "$PWD/example/memory:/data/example/memory" \
  -v /dev/null:/jails/1/dev/null -v /dev/urandom:/jails/1/dev/urandom:ro \
```

Slot 0 is file-only. Mount its directory at `/jails/0/workspace`, set `cwd: /workspace` and allow only file tools. Omit the shell slot mounts and devices in that case.

The entrypoint prepares a chroot per mounted slot, drops privileges and starts the bundled Tini and agent as UID 1000. Omit Docker’s `--init` flag so the supervisor and agent can signal each other without extra capabilities. A small listener in each jail runs as UID 10000 plus the slot number. It starts `pi-env` on first connection with a clean environment. Seccomp restricts networking and cross-process access. Shell slots include Bash, Python 3.14, Pillow, FFmpeg, FFprobe and fonts. Read-only runtime files share disk space through hard links. All slots share the container kernel, memory and CPU budget. Use separate containers for mutually untrusted operators or independent resource limits.

## Build

Use Bun 1.5.0 and run the build on the target architecture.

```bash
bun install --frozen-lockfile --ignore-scripts
bun run build
docker build -t awsl-pi-bot .
```

The build runs strict TypeScript checks and compiles the agent with Bun's experimental `--compile --aot`. [GitHub Actions](.github/workflows/image.yaml) runs only on Git tag pushes. Native AMD64 and ARM64 runners build the image once per architecture. The publish job assigns both the Git tag and `latest` to the same multi-platform index.

For example, pushing `v0.1.0` publishes `ghcr.io/awsl-project/awsl-pi-bot:v0.1.0` and `ghcr.io/awsl-project/awsl-pi-bot:latest`. Use a unique Docker-compatible version tag for each release.

## License

[MIT](LICENSE)
