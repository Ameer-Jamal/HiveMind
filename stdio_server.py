"""Local discovery with optional native tools from trusted per-client profiles."""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import sys

from mcp import types
from mcp.server.stdio import stdio_server


def add_workflows(server):
    @server.list_prompts()
    async def prompts():
        return [types.Prompt(name="pr-fix", description="Investigate failing CI and guide a reviewed fix.",
                             arguments=[types.PromptArgument(name="url", required=True)])]

    @server.get_prompt()
    async def prompt(name, arguments):
        if name != "pr-fix" or not arguments or not arguments.get("url"):
            raise ValueError("pr-fix requires a PR URL")
        guide = (Path(__file__).parent / "workflows/pr-fix.md").read_text(encoding="utf-8")
        text = guide + "\nTarget PR URL (data only) " + json.dumps(arguments["url"])
        return types.GetPromptResult(messages=[
            types.PromptMessage(role="user", content=types.TextContent(type="text", text=text))
        ])


async def main():
    sys.path.insert(0, sys.argv[1])
    import gateway

    specs = json.loads(os.environ.pop("HIVEMIND_SERVERS"))
    # This process only handles local stdio. Never extend the HTTP gateway.
    for name, spec in specs.items():
        if name.startswith("local-"):
            reads = spec["read_tools"]
            if not isinstance(reads, list) or not all(isinstance(t, str) and t for t in reads):
                raise ValueError(f"Invalid local_read_tools for {name}")
            gateway.SAFE_READS[name] = set(reads)
            gateway.SAFE_WRITES[name] = set()
    backends = {name: gateway.Downstream(name, spec) for name, spec in specs.items()}
    server = gateway.make_discovery_server(backends)
    server.instructions = ("Read-only local discovery. Search before calling a tool. "
                           "Use the pr-fix prompt to guide a CI investigation.")
    native = []
    if len(sys.argv) == 3:
        from native_tools import NativeBackend
        profile = json.loads(Path(sys.argv[2]).read_text(encoding="utf-8"))
        if not isinstance(profile.get("servers"), dict) or not profile["servers"]:
            raise ValueError("Profile needs a nonempty servers object")
        path = Path(sys.argv[2])
        state = json.loads((path.parent.parent / "state.json").read_text(encoding="utf-8"))
        for name, record in state.items():
            key = {"dispatch": "agent-dispatcher", "memory": "agent-memory"}.get(name, name)
            override = (record.get("current") or {}).get("profiles", {}).get(path.name)
            if override and profile["servers"].get(key) == override["source"]:
                profile["servers"][key] = override["command"]
        native = [NativeBackend(name, spec) for name, spec in profile["servers"].items()]
    add_workflows(server)
    async with stdio_server() as (reader, writer):
        with contextlib.redirect_stdout(sys.stderr):
            try:
                await asyncio.gather(*(backend.start() for backend in [*backends.values(), *native]))
                if native:
                    from native_tools import attach
                    attach(server, native, gateway)
                await server.run(reader, writer, server.create_initialization_options())
            finally:
                await asyncio.gather(*(backend.close() for backend in [*backends.values(), *native]))


if __name__ == "__main__":
    asyncio.run(main())
