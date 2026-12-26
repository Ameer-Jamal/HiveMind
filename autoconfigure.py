"""Verify local stdio tools before switching a user-level MCP client."""
import asyncio
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile
import time

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

import clients

ROOT = Path(__file__).resolve().parent
ALIASES = {"agentmemory": "agent-memory", "agentdispatcher": "agent-dispatcher",
           "snooze": "snooze", "snoozemcp": "snooze", "repolens": "repolens", "ssmbridge": "ssm"}
DISCOVERY = {"search_tools", "call_tool"}


def private_file(path, data):
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if path.exists() or path.is_symlink():
        if path.is_symlink() or path.read_bytes() != data:
            raise ValueError("Conflicting managed file")
        return False
    with path.open("xb") as f:
        f.write(data)
    return True


def replace(path, before, after, backup):
    if before == after:
        return
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    if before is not None:
        private_file(backup, before)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as f:
        tmp = Path(f.name)
        f.write(after)
    try:
        if path.is_symlink() or (path.read_bytes() if path.exists() else None) != before:
            raise ValueError("Settings changed during verification")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def signature(data):
    return hashlib.sha256(data).hexdigest()[:20]


def candidate(key, value, client):
    name = ALIASES.get(re.sub(r"[-_ ]", "", key.lower()))
    if not name or not isinstance(value, dict):
        return None
    value = clients.normalized(value)
    allowed = {"command", "args", "type", "enabled", "disabled", "env", "cwd"}
    if client == "codex":
        allowed.add("tools")
    if (set(value) - allowed or value.get("type", "stdio") not in ("stdio", "local")
            or value.get("disabled") or not value.get("enabled", True)):
        return None
    command = shutil.which(value.get("command", ""))
    args = value.get("args", [])
    if not command or not isinstance(args, list) or "--channel" in args:
        return None
    if not Path(command).is_absolute() or any(
            "${" in str(v) or "{env:" in str(v) for v in (args, value.get("env", {}))):
        return None
    spec = {"command": command, "args": args}
    for k in ("env", "cwd"):
        if k in value:
            spec[k] = value[k]
    return name, spec


async def inspect_server(spec, combined=False):
    params = StdioServerParameters(command=spec["command"], args=spec.get("args", []),
                                   env=spec.get("env", {}), cwd=spec.get("cwd"))
    async with asyncio.timeout(40):
        async with stdio_client(params) as (r, w), ClientSession(r, w) as session:
            init = await session.initialize()
            caps = init.capabilities
            if not combined:
                if caps.prompts and (await session.list_prompts()).prompts:
                    raise ValueError("Has native prompts")
                if caps.resources and ((await session.list_resources()).resources or
                                       (await session.list_resource_templates()).resourceTemplates):
                    raise ValueError("Has native resources")
                if caps.experimental:
                    raise ValueError("Experimental capabilities")
            tools = {}
            cursor = None
            while True:
                page = await session.list_tools(cursor=cursor)
                for tool in page.tools:
                    if tool.name in tools:
                        raise ValueError("Ambiguous tool")
                    tools[tool.name] = tool.model_dump(mode="json", exclude_none=True)
                cursor = page.nextCursor
                if not cursor:
                    break
            if not tools:
                raise ValueError("Empty catalog")
            if combined:
                if not DISCOVERY <= tools.keys():
                    raise ValueError("Discovery missing")
                result = await session.call_tool("search_tools", {"limit": 50})
                if result.isError or json.loads(result.content[0].text)["unavailable"]:
                    raise ValueError("Discovery unavailable")
                if "pr-fix" not in {p.name for p in (await session.list_prompts()).prompts}:
                    raise ValueError("Workflow missing")
            return tools


async def catalog(servers):
    expected = {}
    for spec in servers.values():
        tools = await inspect_server(spec)
        if "tools" in spec:
            tools = {key: tools[key] for key in spec["tools"]}
        else:
            spec["tools"] = sorted(tools)
        if not tools or tools.keys() & (expected.keys() | DISCOVERY):
            raise ValueError("Empty or overlapping native tool sets")
        expected.update(tools)
    return expected


class Installer:
    def __init__(self, home, interpreter, dry):
        self.home = home
        self.interpreter = interpreter
        self.dry = dry
        self.backup = home / "backups" / f"setup-{time.time_ns()}"
        self.created = []
        self.checked = set()

    def managed(self, path, data):
        if private_file(path, data):
            self.created.append(path)

    def launcher(self):
        # GUI apps may omit Homebrew, nvm or the Python bin directory from PATH.
        node = shutil.which("node")
        if not node:
            raise ValueError("Missing Node")
        paths = os.pathsep.join([str(Path(self.interpreter).parent), str(Path(node).parent)])
        script = (f"import os, runpy\nos.environ['HIVEMIND_HOME'] = {str(self.home)!r}\n"
                  f"os.environ['PATH'] = {paths!r} + os.pathsep + os.getenv('PATH', '')\n"
                  f"runpy.run_path({str(ROOT / 'bin/hivemind')!r}, run_name='__main__')\n").encode()
        path = self.home / "launchers" / (signature(script) + ".py")
        self.managed(path, script)
        return {"command": self.interpreter, "args": [str(path), "serve"]}

    async def configure(self, name, path):
        before = path.read_bytes() if path.exists() else None
        raw = (before or b"").decode("utf-8")
        _, table, _ = clients.decode(name, raw)
        current = clients.servers(name, table)
        old = clients.normalized(current.get("hivemind", {}))
        servers = {}
        if old:
            if old.get("url") or old.get("type", "stdio") not in ("local", "stdio"):
                raise ValueError("Existing remote server")
            args = old.get("args", [])
            if old.get("disabled") or not old.get("enabled", True) or "serve" not in args:
                raise ValueError("Unmanaged or disabled HiveMind")
            tail = args[args.index("serve")+1:]
            if tail:
                if len(tail) != 2 or tail[0] != "--profile" or not re.fullmatch("[a-zA-Z0-9_-]+", tail[1]):
                    raise ValueError("Unknown profile options")
                profile = self.home / "profiles" / (tail[1]+".json")
                if profile.is_symlink():
                    raise ValueError("Symlinked profile")
                servers = json.loads(profile.read_text(encoding="utf-8"))["servers"]
        remove = []
        for key, value in current.items():
            item = candidate(key, value, name)
            if not item:
                continue
            backend, spec = item
            if backend in servers:
                if {k: v for k, v in servers[backend].items() if k != "tools"} != spec:
                    raise ValueError("Conflicting profile entry")
            else:
                servers[backend] = spec
            remove.append(key)
        entry = self.launcher()
        expected = await catalog(servers)
        if remove and ("autoApprove" in old or "alwaysAllow" in old or "tools" in old and name != "codex"):
            raise ValueError("Review existing server-wide permissions")
        if servers:
            data = json.dumps({"servers": servers}, indent=2, sort_keys=True).encode()
            profile_name = name + "-" + signature(data)
            self.managed(self.home / "profiles" / (profile_name+".json"), data)
            entry["args"].extend(["--profile", profile_name])
        updated = clients.render(name, raw, remove, entry)
        _, check, _ = clients.decode(name, updated)
        parsed = clients.normalized(clients.servers(name, check)["hivemind"])
        if any(parsed.get(k) != v for k, v in entry.items()):
            raise ValueError("Configuration round trip failed")
        if servers or not self.checked or parsed.get("env") or parsed.get("cwd"):
            actual = await inspect_server(parsed, combined=True)
            if {k: v for k, v in actual.items() if k not in DISCOVERY} != expected:
                raise ValueError("Tool definition mismatch")
            if not servers and not parsed.get("env") and not parsed.get("cwd"):
                self.checked.add(name)
        same = all(old.get(k) == v for k, v in entry.items()) and not remove
        if not self.dry and not same:
            replace(path, before, updated.encode(), self.backup / name / path.name)
        status = "unchanged" if same else "would configure" if self.dry else "configured"
        print(f"{name}: {status}, verified {len(expected)} native tools, {len(remove)} replacements", flush=True)

    async def run(self):
        failed = False
        found = False
        for name, path in clients.detect():
            found = True
            self.created = []
            try:
                if path.is_symlink():
                    raise ValueError("Symlinked client config")
                await self.configure(name, path)
                if not self.dry:
                    self.created.clear()
            except Exception as exc:
                print(f"{name}: skipped ({type(exc).__name__}), settings preserved", file=sys.stderr)
                failed = True
            finally:
                for path in reversed(self.created):
                    path.unlink(missing_ok=True)
        if self.backup.exists():
            print("Backups:", self.backup)
        if not found:
            print("No supported client detected. Run configure after opening your client.")
        return int(failed)


if __name__ == "__main__":
    os.umask(0o077)
    sys.exit(asyncio.run(Installer(Path(sys.argv[1]), sys.argv[2], "--dry-run" in sys.argv).run()))
