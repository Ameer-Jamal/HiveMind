![HiveMind](https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/docs/assets/hivemind.jpeg)

One local MCP entry point for independently released coding tools. HiveMind
installs pinned Git commits, discovers approved tools on demand, and provides
a guided workflow for PR failures. Each original project owns its source,
configuration, credentials and data.

## One-command install

Install Git, Python 3.11+ and Node.js 22.13+ with npm first. Run the
following as your regular user. The command runs [install.py](install.py)
from this repository's main branch. It checks prerequisites, clones a
versioned local release, installs missing components and configures supported
AI clients. Rerun it to pick up a newer release. Restart open clients.

**macOS and Linux**

```sh
python3 -I -c "import urllib.request as u; exec(u.urlopen('https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/install.py').read())"
```

**Windows PowerShell**

```powershell
python -I -c "import urllib.request as u; exec(u.urlopen('https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/install.py').read())"
```

HiveMind detects user settings for Codex, Claude Code, Claude Desktop,
Cursor, Gemini, Antigravity, Grok, OpenCode, VS Code, Copilot CLI, Zed
and Warp. Open an app once if its config directory does not exist yet.
It leaves project settings alone. Client trust prompts may still appear.
See [platform support](#platform-support) for Windows limitations.

**What changes on disk**

- Fresh clients start with read-only discovery. Existing local stdio entries
  for Memory, Dispatch, Snooze, RepoLens and SSM Bridge can become native
  HiveMind tools. The installer starts those configured programs, reads their
  catalogs and compares the complete tool definitions through HiveMind.
  It does not invoke native write tools. Only use trusted user configs.
- A successful check replaces the matching registrations in one file write.
  The original programs, state and credentials stay in place. Codex tool
  approval rules move with the tools. Disabled, remote or unsupported entries
  stay separate. An unavailable backend, ambiguous names, unsupported config
  syntax or a concurrent edit can skip a client. Check the summary for skips.
- Private profiles, launchers and timestamped backups live under the
  [HiveMind data directory](#managing-versions). To undo a change close the
  client and restore its original file from the reported backup directory.
  For a newly created config remove only the HiveMind entry.
- From a source checkout run `python3 bin/hivemind setup` for the same setup,
  `python3 bin/hivemind install` for components alone, or
  `python3 bin/hivemind configure --dry-run` after installation to preview
  client changes. Use `python` on Windows. Re-run `configure` to detect new
  clients. Releases are kept so older registrations continue to work.

## How tool discovery works

![search_tools and call_tool connect through the local gateway to RepoLens, Dispatch, Snooze and Memory](https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/docs/assets/discovery.png)

RepoLens CI status requires an explicitly selected repository.

The local server offers **search_tools** and **call_tool**. Search for
`memory_search` to get its input schema, then call the matching server and
tool with validated arguments. A disconnected backend appears in
`unavailable` while the others continue working. By default the local server only
exposes selected reads. Discovery reduces what the client initially sees.
It still starts the selected downstream processes.

Request the **pr-fix** prompt with the PR URL in the `url` argument. The
[workflow](workflows/pr-fix.md) guides the client through CI evidence,
memory, delegation, reviewed publication, a Snooze wait, verification and
optional reporting. The client coordinates these steps. The prompt cannot
dispatch, push or send a message by itself. Use a local profile to expose native operations such as prepare_pipeline_wait.

## Replace standalone tool registrations

Use one profile per client. Run `hivemind profile-config` to print a starting
JSON document for the installed components, or copy trusted local stdio
commands from that client's existing settings. Save it as
`profiles/work.json` under the HiveMind data directory described below.
Use UTF-8 and keep the file private. Example for an existing Memory install:

```json
{
  "servers": {
    "agent-memory": {
      "command": "/absolute/path/to/node",
      "args": ["/absolute/path/to/agent-memory.mjs", "mcp", "--allow-write"],
      "tools": ["memory_search", "memory_read", "memory_refresh", "memory_remember"]
    }
  }
}
```

- Set the client arguments to `["serve", "--profile", "work"]` (append
  them after the script path on Windows). The profile launches local programs
  with optional `env` and `cwd`. Use absolute executables. The optional
  `tools` list pins the names exposed from each program. Omitting it exposes
  every tool from that server, including future additions.
- Review writes before enabling them. Native tools have their own client
  approval identities under HiveMind. They use upstream permissions directly.
  The HTTP approval ledger does not govern them. Never blanket-approve the
  combined server. Transfer tool-specific rules and check client hooks.
- Compare names, descriptions, schemas and annotations before removing the
  old entries. Keep the backend installations, state, credentials and
  background services. Duplicate tool names stop startup. Reconnect after a
  backend failure or upgrade. Interrupted calls are never replayed.
- The profile supports tools and initialization instructions. Keep separate
  integrations for server-specific resources, prompts, channels or callbacks.
  The existing read-only discovery tools and PR prompt remain available.
  Profile commands do not enter the HTTP gateway or generic call_tool route.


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

## Automatic updates

Run the one-command installer once on each machine with an older HiveMind.
Setup enables background checks. On the first local MCP start each day,
HiveMind checks for updates without blocking the chat. New sessions use
verified builds. Existing processes keep running their original versions.
No always-on service or remote access to your computer is needed.

- Every four hours GitHub Actions compares public upstream default branches
  against the lockfile. Memory, Dispatch, Snooze, RepoLens and SSM Bridge
  need successful push CI on the exact commit. HiveMind tests the candidate
  pins together and publishes only the lockfile if all checks pass and
  nothing changed while testing. A failure holds the batch for the next run.
- The gateway upstream is private. Machines with Git access check its HEAD
  locally and run the patched gateway tests before switching. Other machines
  retain the published snapshot. No private source is published.
- Machines only update installed, enabled components. Standard profile
  launches can use the managed copy after tool schema checks. Custom launch
  commands stay independent. Changes to approved tool lists require separate
  review. SSM Bridge remains optional.
- Builds happen in new folders. Failed checks preserve the installed version.
  Failed activation checks restore the previous pointer and quarantine the
  revision. Later daily startup failures trigger rollback if the old version
  still passes. This covers launch and MCP compatibility, not every behavior
  or external service failure. User data and completed actions are never
  rolled back or replayed.
- Use `hivemind sync` to check now, `hivemind auto-update off` to pause and
  `hivemind auto-update on` to resume. Automatic checks log to `updates.log`
  in the data directory. The manager itself still upgrades via the installer.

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

- `HIVEMIND_HOME` defaults to `~/.local/share/hivemind`
  (`%LOCALAPPDATA%\hivemind` on Windows). Installed versions,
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
a supported interpreter (`node`, `python3`) with a script path. Keep
`.venv/bin/...` and forward slashes in `components.json`. On Windows HiveMind
maps them to `.venv\Scripts\NAME.exe` and runs `python3` with the
interpreter running HiveMind. Arguments are passed without a shell. Only name tools you have reviewed in `local_read_tools`. HiveMind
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

## Windows quick start

From a source checkout in PowerShell, run these commands. The last
line prints the local command and arguments for a stdio MCP client.

```powershell
python bin/hivemind install
.\bin\hivemind.cmd status
python -c "import sys,json,pathlib; print(json.dumps(dict(command=sys.executable,args=[str(pathlib.Path('bin/hivemind').resolve()),'serve'])))"
```

## Platform support

macOS and Linux behave as before: the manager runs through its shebang,
uses `flock` for the install lock and replaces itself with the child
process. On Windows:

- The manager runs as `python bin\hivemind` or `bin\hivemind.cmd`. Entries
  from `client-config` and the local gateway use `python.exe` plus the
  script path, because Windows cannot execute the shebang file.
- Locking uses `msvcrt`. npm resolves to `npm.cmd`, and virtual
  environment executables live under `.venv\Scripts`.
- Windows has no `exec`, so HiveMind stays as a parent process that relays
  stdio and the exit code. Force-killing that parent can leave the child
  running until its input closes.
- Builds disable `core.autocrlf` in their private checkouts so the discovery
  patch applies. Keep this repository checked out with LF endings, as
  `.gitattributes` requests.
- Windows defaults to Memory, RepoLens and the local gateway. Dispatch depends
  on macOS services and Snooze imports Unix locking APIs, so both are disabled
  on Windows. SSM Bridge and HTTP serving are unverified on Windows.
  Windows CI installs the defaults and tests RepoLens startup, stdio
  discovery and the synthetic extension. The upstream gateway
  test suite runs on Linux only.

## Verification

Run `python3 -m unittest discover -s tests -v`. The [CI workflow](.github/workflows/ci.yml)
runs the manager tests on Linux, macOS and Windows. On Linux and Windows it
builds Memory and the public gateway and checks stdio discovery and a
synthetic extension. Linux also runs the gateway's isolated tests. No live PR or AWS action is
required.

[MIT](LICENSE)
