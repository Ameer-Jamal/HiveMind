![HiveMind](https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/docs/assets/hivemind.jpeg)

**Give your AI coding assistants a shared notebook and a common set of tools.**

Save a fix while working in Claude Code. The next time the same test fails in Codex, ask it to look up what worked. HiveMind runs on your computer, so both assistants can search the same notes.

You can also check a pull request, see which coding agents are available, or check on a scheduled task without leaving your chat.

## One-command install

You’ll need [Git](https://git-scm.com/downloads), [Python 3.11 or newer](https://www.python.org/downloads/), and [Node.js 22.13 or newer](https://nodejs.org/en/download) with npm.

Open your AI apps at least once so HiveMind can find them. Then paste the command for your computer into a terminal.

**macOS and Linux**

```sh
python3 -I -c "import urllib.request as u; exec(u.urlopen('https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/install.py').read())"
```

**Windows PowerShell**

```powershell
python -I -c "import urllib.request as u; exec(u.urlopen('https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/install.py').read())"
```

The [installer](install.py) finds supported apps, backs up settings before changing them, and replaces duplicate connections only after checking that the same tools are available through HiveMind.

## Try it

**Restart your AI app** and try this in a new chat.

> What can you do with HiveMind on this computer? Show me one thing we can try.

New connections start **read-only**. If you already use tools that can save notes or assign work, HiveMind can bring those connections across. [See how to enable additional tools](docs/guide.md#replace-standalone-tool-registrations).

![search_tools and call_tool connect through the local gateway to RepoLens, Dispatch, Snooze and Memory](https://raw.githubusercontent.com/Ameer-Jamal/HiveMind/main/docs/assets/discovery.png)

## Will it work with my setup?

HiveMind supports Codex, Claude Code, Claude Desktop, Cursor, Gemini, Antigravity, Grok, OpenCode, VS Code, Copilot CLI, Zed, and Warp.

On Windows, you get shared memory and repository tools. Task delegation and scheduled checks aren’t available there yet.

**Missing an app?** Open it once, rerun the installer, and restart the app. Check the installer summary for anything it skipped.

[Technical guide](docs/guide.md) · [Updates and rollback](docs/guide.md#automatic-updates) · [MIT license](LICENSE)
