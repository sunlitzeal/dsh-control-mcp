# dsh-control-host

DeepSeek Harness (`dsh`) host plugin for `dsh-control-mcp`.

Runs inside DeepSeek Harness Desktop and serves a local NDJSON IPC socket (`~/.dsh-control/host.sock` on POSIX, `\\.\pipe\dsh-control-<hash>` on Windows) wired directly to `sessionController` and `workspaceRegistry`.

## Supported RPC Methods

- `ping`
- `workspaces`
- `create_workspace`
- `list_sessions`
- `read_session`
- `models`
- `send`
- `status`
- `wait`
- `cancel`
- `answer`
- `rename_session`
- `list_runs`

## HTTP Status Endpoint

When Harness `webServer` is available, exposes `GET /dsh-control/status`.
