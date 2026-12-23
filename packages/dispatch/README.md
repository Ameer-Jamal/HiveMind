# Agent Dispatcher

[![CI](https://github.com/Ameer-Jamal/agent-dispatcher/actions/workflows/ci.yml/badge.svg)](https://github.com/Ameer-Jamal/agent-dispatcher/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

![Agent Dispatcher — one conversation, the right agent for the job.](docs/assets/agent-dispatcher-banner.png)

**Use all your AI coding subscriptions together, from one conversation.**

## What is this?

If you pay for more than one AI coding tool (Codex, Claude Code, OpenCode Go, Antigravity or Cursor), you normally have to pick one and switch by hand when you run low.

Agent Dispatcher runs quietly on your Mac and lets the chat you already use hand work to whichever of your accounts fits best. The work happens in a separate copy of your project, so your files are never touched until you review the result and say it's OK.

**You keep talking to one assistant. It does the delegating.**

## What you can ask

> "Fix the bug described in this ticket, add a regression test, and have another agent review the change before we push."
>
> "Update the test fixtures and lint dependencies. Use the subscriptions that make sense and preserve my Codex allowance."
>
> "Investigate the timeout in this repository. Report the cause and a proposed fix before changing code."

You don't need to say "dispatch". Once installed, your assistant decides when handing work off makes sense, reads the result, and tells you what happened.

## Before you start

- A Mac with [Node.js](https://nodejs.org) 22.13 or newer
- At least one signed-in coding tool: Codex (`codex login`) or Claude Code (`claude auth login`, using your claude.ai subscription)
- Your project in a Git repository with at least one commit

Status: local alpha. It runs on your machine only and uses the logins you already have. It never swaps in paid API billing for you.

## Install

```sh
git clone https://github.com/Ameer-Jamal/agent-dispatcher.git
cd agent-dispatcher
npm ci
npm run build
npm link

agent-dispatcher setup
agent-dispatcher register
agent-dispatcher doctor
agent-dispatcher service install
```

What each step does:

1. **`setup`** creates your private settings. New installs accept any accessible Git checkout or linked worktree with a commit. Only connect trusted clients and dispatch trusted repositories. Use `setup --root PATH` to limit access. Existing nonempty lists stay in effect until you run `setup --all-git`.
2. **`register`** connects it to your chat apps. Restart them afterwards. In Codex, open `/hooks` and review the new PreToolUse command. Codex skips untrusted hooks.
3. **`doctor`** checks that you're signed in and that your plans have room. It never uses an AI model.
4. **`service install`** keeps the dispatcher running in the background.

Codex and Claude Code are on by default. To add more, turn them on yourself and check again:

```sh
agent-dispatcher enable opencode
agent-dispatcher enable antigravity
agent-dispatcher enable cursor
agent-dispatcher doctor
```

## Who does what

| Kind of work                                               | Tried first |
| ---------------------------------------------------------- | ----------- |
| New features and tricky fixes                              | Claude Code |
| Small jobs: tests, renames, formatting, dependency updates | OpenCode Go |
| Digging into a bug                                         | Claude Code |
| A second opinion on a change                               | Antigravity |
| You asked for a specific tool                              | That tool   |

These are sensible defaults, not rankings. You can change them. Cursor joins in when it's enabled and signed in. More in [agent support](docs/agents.md).

## Staying in control

- **Your files are safe.** Work runs in an isolated copy. You or your assistant review the changes before anything is applied, and anything you edited in the meantime is kept.
- **Nothing is published without you.** It never merges or pushes on its own.
- **Your Codex allowance is protected.** By default it keeps 30% of Codex in reserve for your own chats.
- **No surprise bills.** It only uses the subscriptions you've signed in to and enabled.
- **Jobs survive restarts.** If your chat closes or your Mac restarts, finished results are waiting when you come back.
- **Helpers can't spawn more helpers**, and they don't get access to your connected tools. Your assistant passes along any context they need.

## Getting results back in your chat

- **Codex:** results come back into the same chat when [Snooze](docs/reference.md) is set up.
- **Claude Code:** start it with the launcher so results come back into the same conversation:

  ```sh
  agent-dispatcher claude
  agent-dispatcher claude --resume SESSION_UUID
  ```

  Claude Code started any other way, including the desktop app, can still send work out. Results wait in the inbox until you ask for them.

- **Other MCP apps:** connect the dispatcher as a local MCP server. Results wait in the inbox; ask your assistant to check it.

Using Muse? See [Muse gateway](docs/muse-gateway.md) and [paired Muse requests](docs/muse.md).

## Everyday commands

```sh
agent-dispatcher status                          # is it healthy, and how are my plans doing?
agent-dispatcher recover /path/to/repository     # find unfinished or unread work
agent-dispatcher get TASK_ID                     # see one task in full
agent-dispatcher cancel TASK_ID                  # stop a task
agent-dispatcher service stop                    # pause the background service
agent-dispatcher service start                   # resume it
```

## Something not working?

1. Run `agent-dispatcher doctor`. It tells you which account needs attention.
2. Sign in again to the tool it names (for example `codex login`).
3. Check [troubleshooting](docs/troubleshooting.md) for the common cases.

## Go further

[Advanced usage](docs/advanced.md) covers recovering timed-out work, the usage report, routing preview and budget pacing.

[Configuration and tools](docs/reference.md) · [Architecture](docs/architecture.md) · [Coordinator policies](docs/coordinator-policy.md) · [Workflows](docs/workflows.md) · [Verification](docs/verification.md) · [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md)

## Uninstall

```sh
agent-dispatcher service uninstall
agent-dispatcher unregister
npm unlink -g @ameer-jamal/agent-dispatcher
```

Your settings and saved results are kept. Cursor rules added through its app are removed there. See [configuration and interfaces](docs/reference.md) for where things live.

MIT licensed. Contributions and focused bug reports are welcome.
