# HiveMind

**One local mind for the coding agents you already use.**

HiveMind installs these tools as one product. Each one stays its own program, because they fail and update differently. You talk to them through a single command.

| Command | What it does |
| --- | --- |
| `hivemind memory` | Shared Markdown notebook. Search a page, save a lesson, reuse it in the next chat. |
| `hivemind dispatch` | Hand work to whichever coding subscription fits, in a separate checkout, and review the result before it touches your files. |
| `hivemind snooze` | Wait on a timer, a file, or a status command. The wait does not spend model calls. |
| `hivemind repolens` | Read pull requests, diffs, pipelines, and contribution history from GitHub and Bitbucket. |
| `hivemind gateway` | Optional private gateway so a paired Muse can call the tools on this Mac. |

Memory, dispatch, and snooze are the agent loop: remember, delegate, and wait. RepoLens is how that loop reads a repository. The gateway is the private door onto the loop.

## Install

You need **Node.js 22.13+**, **Python 3.11+**, and **Git**. macOS or Linux. Dispatch and the gateway are written for a Mac.

```sh
git clone https://github.com/Ameer-Jamal/HiveMind.git
cd HiveMind
bin/hivemind install
bin/hivemind memory setup
bin/hivemind dispatch setup
bin/hivemind dispatch register
bin/hivemind dispatch doctor
```

Put `bin` on your `PATH` if you want to type `hivemind` from anywhere:

```sh
export PATH="$PWD/bin:$PATH"
```

## Everyday commands

```sh
hivemind memory search "java local runner" --json
hivemind memory show "topics/local-runner.md" --start 15 --lines 40
hivemind dispatch doctor
hivemind snooze --help
hivemind repolens-install --help
```

Component details live with the code:

- [Memory](packages/memory/README.md)
- [Dispatch](packages/dispatch/README.md)
- [Snooze](packages/snooze/README.md)
- [RepoLens MCP](packages/repolens/README.md)
- [Gateway](packages/gateway/README.md)

## Already using the separate tools?

HiveMind reads an existing installation instead of moving your notes, tasks, or timers.

- Memory settings stay in `~/.config/agent-memory` when that folder already has state. A new install uses `~/.config/hivemind/memory`.
- A new memory folder defaults to `~/HiveMind/memory`. An existing folder is left where it is.
- Dispatch state stays in `~/.local/share/agent-dispatcher`.
- Snooze state stays in `~/.local/share/snooze-mcp`.
- RepoLens keeps using its existing local config. HiveMind does not move tokens or selected repositories.
- Rule files, hook ids, and the memory MCP server id keep the names your current apps already point at. Re-run `hivemind memory setup` when you want agent instructions to mention `hivemind memory`.

## License

[MIT](LICENSE)
