"""Exercise the installed stdio endpoint without accessing live agent state."""
import asyncio
import json
import os
from pathlib import Path
import sys
import tempfile

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client


async def smoke():
    with tempfile.TemporaryDirectory() as home:
        env = dict(HOME=home, PATH=os.environ["PATH"], HIVEMIND_HOME=os.environ["HIVEMIND_HOME"],
                   XDG_CONFIG_HOME=home+"/config", XDG_DATA_HOME=home+"/data",
                   USERPROFILE=home, APPDATA=home+"/AppData/Roaming", LOCALAPPDATA=home+"/AppData/Local")
        cli = str(Path("bin/hivemind").resolve())
        # Windows cannot execute the shebang script, so launch it with this interpreter.
        command, args = (sys.executable, [cli, "serve"]) if os.name == "nt" else (cli, ["serve"])
        params = StdioServerParameters(command=command, args=args, env=env)
        async with stdio_client(params) as (r, w), ClientSession(r, w) as session:
            await session.initialize()
            assert {t.name for t in (await session.list_tools()).tools} == {"search_tools", "call_tool"}
            guide = await session.get_prompt("pr-fix", {"url": "https://example.org/pr/1"})
            assert "prepare_pipeline_wait" in guide.messages[0].content.text
            search = await session.call_tool("search_tools", {"query": "memory_search"})
            assert not search.isError, search
            matches = json.loads(search.content[0].text)["tools"]
            assert any(t["tool"] == "memory_search" for t in matches), search
            blocked = await session.call_tool("call_tool", {"server": "agent-memory", "tool": "memory_remember"})
            assert blocked.isError
            print("Discovery, workflow and blocked write verified")


asyncio.run(asyncio.wait_for(smoke(), 45))
