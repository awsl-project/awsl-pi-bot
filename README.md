# awsl-pi-bot

A self-hosted HTTP and WebSocket agent built on Pi Durable. The image includes a Bun AOT executable and the matching upstream `pi-env` binary for Linux AMD64 and ARM64.

## Quick start

Use an OpenAI-compatible chat completions endpoint. Set `MODEL_BASE_URL` to the API base including the version prefix, `MODEL_ID` to the model name, and `API_KEY` to its credential.

```sh
export BOT_TOKEN="$(openssl rand -hex 32)"
docker run -d --name pi-bot -p 127.0.0.1:8080:8080 \
  -e BOT_TOKEN -e MODEL_BASE_URL -e MODEL_ID -e API_KEY \
  -v pi-data:/data ghcr.io/awsl-project/awsl-pi-bot:latest

curl -H "Authorization: Bearer $BOT_TOKEN" -H 'Content-Type: application/json' \
  -d '{"session":"chat","id":"demo-1","text":"Hello!"}' http://localhost:8080/v1/messages
curl -H "Authorization: Bearer $BOT_TOKEN" -H 'Accept: text/event-stream' \
  http://localhost:8080/v1/tasks/demo-1
```

The default workspace runs a single chat session with persistent history and automatic compaction. It grants no tool access. Keep the API on a trusted network and use TLS for remote clients.

## Requests

- `POST /v1/messages` accepts a unique request ID, a session name and text. The default mode is `queue`. Use `reject` to fail when busy or `interrupt` with a target ID and the interrupt permission.
- `GET /v1/tasks/{id}` returns the current state and final answer. With `Accept: text/event-stream` it waits for a final event.
- `DELETE /v1/tasks/{id}` cancels a request with the interrupt permission.
- `/v1/ws` accepts the same messages over WebSocket and returns acknowledgements and final results.

Use a workspace bearer token for every request. Repeating an ID with the same input retrieves the task. Reusing it with different input returns a conflict.

## Custom workspaces

Mount a YAML file and pass its path after the image name. Mount separate writable directories under `/data` for UID 1000, GID 1001. Relative paths resolve from the configuration directory.

```yaml
listen: {hostname: "0.0.0.0", port: 8080}
workspaces:
  - id: example
    session: chat
    tokenEnv: BOT_TOKEN
    model:
      id: example-model
      baseUrl: https://api.example.com/v1
      keyEnv: API_KEY
    paths:
      agents: /opt/defaults/AGENTS.md
      archive: /opt/defaults/archive.md
      workspace: /data/example/workspace
      memory: /data/example/memory
      state: /data/example/state
    permissions: [interrupt, create_session]
    commands: [/help, /status, /new, /compact, /model]
```

Use distinct bearer tokens, data directories and instruction files for each workspace. See [the configuration schema](src/config.ts) for session allowlists, fallback models and background delegation.

MCP servers support Streamable HTTP, SSE and stdio. Each server needs an explicit tool allowlist. Stdio commands run with the agent's privileges. Use only trusted commands and independently authorize access on each server.

Native file and shell tools require a separately isolated execution environment. The image provides `/opt/runner/pi-env` for that environment. It does not start a privileged runner or a channel adapter.

## Build

```sh
bun install --frozen-lockfile --ignore-scripts
bun run build
docker build -t awsl-pi-bot .
```

The build runs strict TypeScript checks and Bun's experimental `--compile --aot` on the target architecture. CI builds on native runners and publishes a single multi-platform `latest` tag.
