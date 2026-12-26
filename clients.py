"""Adapters for user-level MCP configs. No project files or credential stores."""
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tomllib


def detect():
    home = Path.home()
    config = Path(os.getenv("XDG_CONFIG_HOME") or home / ".config")
    support = {"darwin": home / "Library/Application Support",
               "win32": Path(os.getenv("APPDATA") or home / "AppData/Roaming")}.get(sys.platform, config)
    entries = [
        ("codex", Path(os.getenv("CODEX_HOME") or home / ".codex") / "config.toml", "codex"),
        ("claude", home / ".claude.json", "claude"),
        ("claude-desktop", support / "Claude/claude_desktop_config.json", ""),
        ("cursor", home / ".cursor/mcp.json", "cursor-agent"),
        ("grok", home / ".grok/config.toml", "grok"),
        ("gemini", home / ".gemini/settings.json", "gemini"),
        ("agy", home / ".gemini/config/mcp_config.json", "agy"),
        ("agy-cli", home / ".gemini/antigravity-cli/mcp_config.json", ""),
        ("agy-ide", home / ".gemini/antigravity-ide/mcp_config.json", ""),
        ("agy-legacy", home / ".gemini/antigravity/mcp_config.json", ""),
        ("copilot", home / ".copilot/mcp-config.json", "copilot"),
        ("vscode", support / "Code/User/mcp.json", ""),
        ("zed", config / "zed/settings.json", "zed"),
        ("warp", home / ".warp/.mcp.json", ""),
    ]
    opencode = config / "opencode"
    path = opencode / "opencode.jsonc"
    if not path.exists() and (opencode / "opencode.json").exists():
        path = opencode / "opencode.json"
    entries.append(("opencode", path, "opencode"))
    for name, path, cli in entries:
        if path.is_file() or (cli and shutil.which(cli)) or (
            name in {"vscode", "claude-desktop", "warp", "cursor"} and path.parent.is_dir()
        ):
            yield name, path


def unique(pairs):
    result = {}
    for k, v in pairs:
        if k in result:
            raise ValueError("duplicate JSON keys")
        result[k] = v
    return result


def decode(name, raw):
    if name in ("codex", "grok"):
        data = tomllib.loads(raw)
        return data, data.setdefault("mcp_servers", {}), ""
    # Keep leading JSONC comments. Refuse to discard embedded comments.
    prefix = re.match(r'(?:(?:\s+)|(?://[^\n]*\n)|(?:/\*.*?\*/))*', raw, re.S)[0]
    data = json.loads(raw[len(prefix):] or "{}", object_pairs_hook=unique)
    key = {"opencode": "mcp", "vscode": "servers", "zed": "context_servers"}.get(name, "mcpServers")
    return data, data.setdefault(key, {}), prefix


def servers(name, table):
    if name == "opencode" and "servers" in table:
        return table["servers"]
    return table


def normalized(spec):
    result = spec.copy()
    if isinstance(result.get("command"), list):
        result["command"], *result["args"] = result["command"]
    if "environment" in result:
        result["env"] = result.pop("environment")
    return result


def render(name, raw, remove, entry):
    data, table, prefix = decode(name, raw)
    dest = servers(name, table)
    if name == "opencode" and not table:
        dest = table.setdefault("servers", {})
    new = dict(dest.get("hivemind", {}))
    new.update(entry)
    if name == "opencode":
        new["type"] = "local"
        new["command"] = [new["command"], *new.pop("args")]
        if "env" in new:
            new["environment"] = new.pop("env")
    if name == "copilot":
        new.setdefault("type", "local")
        new.setdefault("tools", ["*"])
    if name in ("claude", "vscode"):
        new.setdefault("type", "stdio")
    for key in remove:
        spec = dest.pop(key)
        if "tools" in spec and name == "codex":
            for tool, policy in spec["tools"].items():
                if new.setdefault("tools", {}).setdefault(tool, policy) != policy:
                    raise ValueError("conflicting tool approvals")
    dest["hivemind"] = new
    if name not in ("codex", "grok"):
        return prefix + json.dumps(data, indent=2, ensure_ascii=False) + "\n"
    # Only rewrite recognized server sections. Check the whole document for drift.
    result = []
    for part in re.split(r"(?m)(?=^[ \t]*\[)", raw):
        header = re.match(r'\s*\[mcp_servers\.([\w-]+)(?:\.|\])', part)
        if not header or header[1] not in {*remove, "hivemind"}:
            result.append(part)
    result.append("\n[mcp_servers.hivemind]\n")
    for key, value in new.items():
        if key != "tools":
            result.append(f"{key} = {json.dumps(value)}\n")
    for tool, policy in new.get("tools", {}).items():
        result.append(f"[mcp_servers.hivemind.tools.{json.dumps(tool)}]\n")
        for key, value in policy.items():
            result.append(f"{key} = {json.dumps(value)}\n")
    output = "".join(result)
    if tomllib.loads(output) != data:
        raise ValueError("unsupported TOML layout")
    return output
