# ![HiveMind](docs/assets/hivemind.jpeg)

One local MCP entry point for independently released coding tools. HiveMind
installs pinned Git commits, discovers approved tools on demand, and provides
a guided workflow for PR failures. Each original project owns its source,
configuration, credentials and data.

## Quick start

Use macOS or Linux with Git, Python 3.11+, Node 22.13+ and npm. Dispatch
and some gateway features require macOS.

```sh
git clone https://github.com/Ameer-Jamal/HiveMind.git
cd HiveMind
export PATH="$PWD/bin:$PATH"
hivemind install
hivemind status
hivemind workflow pr-fix
```

Register the absolute path printed by `command -v hivemind` as a stdio
MCP command with arguments `["serve"]`. Restart the client after changing
components. This opens no network listener. No installer changes client
settings or registers background services.

## How tool discovery works

![search_tools and call_tool connect through the local gateway to RepoLens, Dispatch, Snooze and Memory](docs/assets/discovery.svg)

RepoLens CI status requires an explicitly selected repository.

The local server offers **search_tools** and **call_tool**. Search for
`memory_search` to get its input schema, then call the matching server and
tool with validated arguments. A disconnected backend appears in
`unavailable` while the others continue working. The local server only
exposes selected reads. Discovery reduces what the client initially sees.
It still starts the selected downstream processes.

Request the **pr-fix** prompt with the PR URL in the `url` argument. The
[workflow](workflows/pr-fix.md) guides the client through CI evidence,
memory, delegation, reviewed publication, a Snooze wait, verification and
optional reporting. The client coordinates these steps. The prompt cannot
dispatch, push or send a message by itself. Keep existing native connections
for authorized writes and provider-specific tools such as prepare_pipeline_wait.

## Components

| Name | Upstream | Default |
| --- | --- | --- |
| memory | [Agent Memory](https://github.com/Ameer-Jamal/agent-memory) | Search and read |
| dispatch | [Agent Dispatcher](https://github.com/Ameer-Jamal/agent-dispatcher) | Usage status |
| snooze | [Snooze](https://github.com/Ameer-Jamal/snooze-mcp) | Jobs and scheduler status |
| repolens | [RepoLens](https://github.com/Ameer-Jamal/RepoLens) | Repository selection only |
| gateway | [Muse Mac Gateway](https://github.com/Ameer-Jamal/muse-mac-gateway) | Discovery runtime, HTTP off |
| ssm | [SSM Bridge](https://github.com/Ameer-Jamal/SSM-Bridge) | Disabled, native only |

To expose selected RepoLens reads on stdio, put an array like
`[{"provider":"github","owner":"example","slug":"project"}]` in
`$HIVEMIND_HOME/repositories.json`. RepoLens must already have access.
Use the upstream setup guides to configure providers.

## Managing versions

```sh
hivemind doctor
hivemind update repolens
hivemind rollback repolens
hivemind enable ssm
hivemind disable ssm
hivemind memory search "local runner" --json
hivemind dispatch doctor
hivemind snooze --help
```

- `HIVEMIND_HOME` defaults to `~/.local/share/hivemind`. Installed versions,
  per-machine overrides and the previous version pointer live there.
  Existing component state stays in its upstream location. Back up any
  custom configuration under the old packages directory before switching.
  Replace client paths that referenced that directory.
- `install [name]` builds from [the lockfile](components.lock.json).
  `update [name]` explicitly trusts the current upstream HEAD and builds it.
  Omitting the name targets enabled components. Review upstream changes
  first. Git builds execute third-party code. Python dependencies follow
  upstream package constraints. Only Git revisions are locked here.
- Successful builds switch the local pointer atomically per component.
  Failed builds leave the old pointer intact. Rollback swaps the current and
  prior installations. It does not revert data. Older directories are kept
  for existing processes. Restart clients to use a new revision. To share
  a tested version, change its commit in the tracked lockfile.
- `status` reports local commits and paths. `doctor` checks launch files
  and invokes the upstream Memory and Dispatch doctors. It cannot verify
  every credential or remote service.
- `client-config` prints individual native MCP entries, which can expose
  additional operations. Review before merging with an existing client.
  `disable` stops new launches through HiveMind. It does not terminate
  processes or revoke independent registrations.

## Add a local MCP

Add a key to [components.json](components.json) and its full 40-character
commit SHA under the same name in the lockfile. Then run
`hivemind enable example` and reconnect.

```json
{
  "example": {
    "repo": "https://github.com/OWNER/PROJECT.git",
    "build": "none",
    "run": ["python3", "server.py"],
    "args": ["serve"],
    "enabled": false,
    "local_read_tools": ["lookup"]
  }
}
```

Build choices are `none`, `node` (production npm dependencies),
`typescript` (npm ci and build) and `python` (editable virtual environment
with MCP 1.x). Use a relative executable like `.venv/bin/project-mcp` or
a supported interpreter with a script path. Arguments are passed without
a shell. Only name tools you have reviewed in `local_read_tools`. HiveMind
cannot enforce what third-party code does internally. Omitting that list
keeps the extension out of unified discovery. Extensions never enter the
HTTP allowlist through this setting.

## Optional private HTTP gateway

The upstream gateway is private. The default locked install uses the
[already published snapshot](https://github.com/Ameer-Jamal/HiveMind/tree/b7f553a38caba85552767ff1daaa0e9effa07aaf/packages/gateway).
Its executable source matches the upstream pin. With access, use
`HIVEMIND_PUBLIC_GATEWAY=0 hivemind install gateway` for the original repo.
Gateway updates need upstream access. Both paths apply the same
[discovery patch](gateway-discovery.patch). If upstream changes conflict,
the build fails and keeps the previous installation.

`hivemind gateway-config` prints a read-only starting config. Save a
reviewed copy to `$HIVEMIND_HOME/gateway.json` or set `GATEWAY_CONFIG`.
Start with `hivemind gateway`. The default host is loopback. Use bearer
authentication on `/mcp/discovery`. Removing the discovery flag restores
the upstream per-server endpoints. The HTTP configuration has its own
repository allowlist. Keep credentials and configurations outside Git.

## Verification

Run `python3 -m unittest discover -s tests -v`. The [CI workflow](.github/workflows/ci.yml)
also builds the public gateway, runs its isolated tests, and checks stdio
discovery and a synthetic extension. No live PR or AWS action is
required.

[MIT](LICENSE)
